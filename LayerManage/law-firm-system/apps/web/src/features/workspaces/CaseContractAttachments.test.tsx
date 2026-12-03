import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import CaseContractAttachments from './CaseContractAttachments';
import { get, post } from './api';
vi.mock('./api', () => ({ get: vi.fn(), post: vi.fn(), errorMessage: (e: Error) => e.message }));
vi.mock('./AttachmentItem', () => ({ default: ({ id }: { id: string }) => <span>{JSON.parse(id.slice(10)).name}</span> }));
const original = { id: 'file-1', fileName: '误传.pdf', fileType: 'application/pdf' };
const info = { id: 'seal-1', caseId: 'case-1', version: 3, status: 'STAMPED', canChangeAttachments: true, stampedFiles: [original], retiredFiles: [] as typeof original[] };
const ref = 'case-file:' + JSON.stringify({ id: original.id, name: original.fileName, mimeType: original.fileType });
beforeEach(() => { vi.resetAllMocks(); vi.mocked(get).mockResolvedValue(info); vi.mocked(post).mockResolvedValue({ saved: true }); });
afterEach(cleanup);
test('remove is beside the file, requires confirmation, saves immediately and retains history', async () => {
  const saved = vi.fn();
  render(<CaseContractAttachments caseId="case-1" tableId="table" value={[ref]} onSaved={saved} />);
  fireEvent.click(await screen.findByRole('button', { name: '移除' }));
  expect(post).not.toHaveBeenCalled();
  expect(await screen.findByText('移除此附件？')).toBeTruthy();
  vi.mocked(get).mockResolvedValue({ ...info, version: 4, stampedFiles: [], retiredFiles: [original] });
  fireEvent.click(await screen.findByRole('button', { name: '移 除' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/case-seals/seal-1/attachments', { version: 3, removeIds: ['file-1'], attachments: [], reason: '移除误传附件' }));
  expect(await screen.findByText('当前没有盖章合同附件，请重新上传正确文件。')).toBeTruthy();
  expect(screen.getByText('已移除附件（历史记录）')).toBeTruthy();
  expect(saved).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: '上传附件' })).toBeTruthy();
});
test('non-reviewers retain the attachment display without mutation controls', async () => {
  vi.mocked(get).mockRejectedValue(Error('无权访问'));
  render(<CaseContractAttachments caseId="case-1" tableId="table" value={[ref]} onSaved={vi.fn()} />);
  await waitFor(() => expect(get).toHaveBeenCalled());
  expect(screen.getByText('误传.pdf')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '移除' })).toBeNull();
  expect(screen.queryByRole('button', { name: '上传附件' })).toBeNull();
});
test('stale version errors preserve current attachment and offer refresh', async () => {
  vi.mocked(post).mockRejectedValue(Error('附件已变化，请刷新后操作'));
  const saved = vi.fn();
  render(<CaseContractAttachments caseId="case-1" tableId="table" value={[ref]} onSaved={saved} />);
  fireEvent.click(await screen.findByRole('button', { name: '移除' }));
  fireEvent.click(await screen.findByRole('button', { name: '移 除' }));
  expect(await screen.findByText('附件已变化，请刷新后操作')).toBeTruthy();
  expect(screen.getByText('误传.pdf')).toBeTruthy();
  expect(saved).not.toHaveBeenCalled();
});

test('selecting several seal files saves them in a single versioned request', async () => {
  const saved = vi.fn();
  const { container } = render(<CaseContractAttachments caseId="case-1" tableId="table" value={[ref]} onSaved={saved} />);
  await screen.findByRole('button', { name: '上传附件' });
  const input = container.querySelector('input[type=file]')!;
  expect(input).toHaveAttribute('multiple');
  fireEvent.change(input, { target: { files: [
    new File(['signature 1'], '甲.pdf', { type: 'application/pdf' }),
    new File(['signature 2'], '乙.pdf', { type: 'application/pdf' }),
  ] } });
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(post).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledWith('/case-seals/seal-1/attachments', expect.objectContaining({
    version: 3, removeIds: [],
    attachments: [
      expect.objectContaining({ fileName: '甲.pdf', category: '合同附件' }),
      expect.objectContaining({ fileName: '乙.pdf', category: '合同附件' }),
    ],
  }));
});
