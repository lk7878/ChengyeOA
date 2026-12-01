import { createHash } from 'node:crypto';
import path from 'node:path';
import { assertExactKeys, normalizeRequiredText } from '../../domain/master-data/master-data-validation';
import { check } from '../../domain/workflow/schema';

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export function prepareIssuedInvoiceFiles(input: unknown) {
  check(Array.isArray(input) && input.length > 0 && input.length <= 20, '请上传 1 至 20 个发票附件');
  let total = 0;
  return input.map(file => {
    assertExactKeys(file, ['fileName', 'base64']);
    const fileName = normalizeRequiredText(file.fileName, 1, 255);
    check(!/[\\/\u0000-\u001f\u007f]/.test(fileName), '发票附件文件名无效');
    const extension = path.extname(fileName).toLowerCase();
    check(['.pdf', '.png', '.jpg', '.jpeg'].includes(extension), '发票附件仅支持 PDF、PNG、JPG');
    const base64 = file.base64;
    check(typeof base64 === 'string' && base64.length > 0 &&
      base64.length <= Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 &&
      base64.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(base64), '发票附件内容无效');
    const bytes = Buffer.from(base64, 'base64');
    check(bytes.length > 0 && bytes.toString('base64') === base64, '发票附件内容无效');
    total += bytes.length;
    check(total <= MAX_ATTACHMENT_BYTES, '发票附件合计不能超过 10 MB');
    const matchesType = extension === '.pdf'
      ? bytes.subarray(0, 1024).includes('%PDF-')
      : extension === '.png'
        ? bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        : bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
    check(matchesType, '发票附件内容与文件格式不一致');
    return { fileName, sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
  });
}

export function sameIssuedInvoiceFiles(
  existing: { fileName: string; sha256: string }[],
  incoming: { fileName: string; sha256: string }[],
): boolean {
  const keys = (files: { fileName: string; sha256: string }[]) =>
    files.map(({ fileName, sha256 }) => JSON.stringify([fileName, sha256])).sort();
  const nextKeys = keys(incoming);
  return existing.length === incoming.length && keys(existing).every((key, index) => key === nextKeys[index]);
}
