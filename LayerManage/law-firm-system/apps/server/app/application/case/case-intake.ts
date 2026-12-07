import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MasterDataError } from '../../domain/master-data/master-data-errors';
import { assertExactKeys, normalizeRequiredText } from '../../domain/master-data/master-data-validation';
import {
  ATTACHMENT_CATEGORIES,
  INTAKE_FIELDS,
  INTAKE_OPTIONS,
  CaseIntake,
  intakeSelections,
} from './intake-contract';

export function invalidCaseField(path: string, message: string): never {
  throw new MasterDataError('VALIDATION_FAILED', 400, { caseField: { path, message } });
}

export function validateCaseField<T>(path: string, message: string, validate: () => T): T {
  try {
    return validate();
  } catch (error) {
    if (error instanceof MasterDataError && error.code === 'VALIDATION_FAILED' && !error.errors?.caseField)
      invalidCaseField(path, message);
    throw error;
  }
}

export function normalizeIntake(input: unknown): CaseIntake {
  if (input === undefined) return {};
  assertExactKeys(
    input,
    INTAKE_FIELDS.map(([key]) => key),
  );
  const result: CaseIntake = {};
  for (const [key, label, kind] of INTAKE_FIELDS) {
    const value = input[key];
    if (value === undefined || value === null || value === '') continue;
    const field = 'intakeData.' + key;
    const invalid = (message: string) => invalidCaseField(field, message);
    if (kind === 'multi') {
      const selections = intakeSelections(value);
      if (
        (!Array.isArray(value) && typeof value !== 'string') ||
        selections.some((v) => !INTAKE_OPTIONS[key].includes(v))
      )
        invalid(`请重新选择「${label}」`);
      // Keep legacy single values stable when round-tripping old records.
      result[key] =
        typeof value === 'string' && !value.startsWith('[')
          ? value
          : JSON.stringify([...new Set(selections)]);
      continue;
    }
    if (kind === 'boolean') {
      if (value !== true && value !== false && value !== 'true' && value !== 'false') invalid(`请重新选择「${label}」`);
      result[key] = String(value);
      continue;
    }
    const maxLength = kind === 'textarea' ? 2000 : 200;
    const text = validateCaseField(field, `「${label}」请输入 1–${maxLength} 个字符`,
      () => normalizeRequiredText(value, 1, maxLength));
    if (
      kind === 'money' ||
      kind === 'ratio' ||
      kind === 'integerRatio' ||
      kind === 'number' ||
      kind.startsWith('formula')
    ) {
      if (!/^\d{1,16}(\.\d{1,2})?$/.test(text)) invalid(`「${label}」请输入非负数，整数最多 16 位，小数最多 2 位`);
      if ((kind === 'ratio' || kind === 'integerRatio' || kind === 'formulaRatio') && Number(text) > 100)
        invalid(`「${label}」不能超过 100%`);
      if (kind === 'integerRatio' && !/^\d+$/.test(text)) invalid(`「${label}」请输入整数`);
      const [whole, fraction = ''] = text.split('.');
      result[key] =
        kind === 'integerRatio' ? String(BigInt(whole)) : `${BigInt(whole)}.${fraction.padEnd(2, '0')}`;
    } else if (kind === 'datetime') {
      if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/.test(text)) invalid(`「${label}」的日期或时间格式无效`);
      const calendar = text.slice(0, 10);
      const calendarDate = new Date(calendar);
      if (!Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== calendar)
        invalid(`「${label}」的日期或时间格式无效`);
      const date = new Date(text);
      if (!Number.isFinite(date.getTime())) invalid(`「${label}」的日期或时间格式无效`);
      result[key] = text;
    } else {
      if (kind === 'select' && !INTAKE_OPTIONS[key].includes(text)) invalid(`请重新选择「${label}」`);
      // Historical handling-lawyer names may round-trip. CaseService verifies every new selection.
      if (kind === 'user' && key !== 'handlingLawyer' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text))
        invalid(`请重新选择「${label}」`);
      if (key === 'customerPhone' && !/^[+\d][\d\s()-]{2,29}$/.test(text)) invalid('请输入有效客户电话');
      result[key] = text;
    }
  }
  if (intakeSelections(result.agencyProcedure).includes('自定义') && !result.customProcedure)
    invalidCaseField('intakeData.customProcedure', '请输入自定义代理程序');
  if (!intakeSelections(result.agencyProcedure).includes('自定义')) delete result.customProcedure;
  return result;
}

const MAX_BYTES = 10 * 1024 * 1024;
const storageRoot = () => path.join(process.cwd(), 'var', 'storage', 'case-files');
interface PreparedAttachment {
  fileName: string;
  fileType: string;
  category: string;
  filePath: string;
  buffer: Buffer;
}

export function prepareAttachments(input: unknown): PreparedAttachment[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 20) invalidCaseField('attachments', '请选择最多 20 个附件');
  let total = 0;
  return input.map((file) => {
    const { fileName, fileType, category } = validateCaseField('attachments', '附件资料无效，请重新选择文件', () => {
      assertExactKeys(file, ['fileName', 'fileType', 'category', 'base64']);
      return {
        fileName: normalizeRequiredText(file.fileName, 1, 255),
        fileType: normalizeRequiredText(file.fileType, 1, 100),
        category: normalizeRequiredText(file.category, 1, 20),
      };
    });
    if (!ATTACHMENT_CATEGORIES.some((value) => value === category)) invalidCaseField('attachments', '附件分类无效，请重新选择文件');
    if (!/\.(pdf|docx?|xlsx?|pptx?|txt|csv|rtf|png|jpe?g|gif|webp|bmp|tiff?|heic)$/i.test(fileName))
      invalidCaseField('attachments', '附件格式不受支持，请重新选择文件');
    if (
      typeof file.base64 !== 'string' ||
      file.base64.length > Math.ceil(MAX_BYTES / 3) * 4 ||
      file.base64.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(file.base64)
    )
      invalidCaseField('attachments', '附件内容无效或超过 10 MB，请重新选择文件');
    const buffer = Buffer.from(file.base64, 'base64');
    total += buffer.length;
    if (!buffer.length || total > MAX_BYTES || buffer.toString('base64') !== file.base64) invalidCaseField('attachments', '请上传非空附件，所有附件合计不得超过 10 MB');
    return { fileName, fileType, category, buffer, filePath: randomUUID() };
  });
}

export function persistAttachments(files: PreparedAttachment[]): void {
  if (!files.length) return;
  fs.mkdirSync(storageRoot(), { recursive: true });
  for (const file of files)
    fs.writeFileSync(path.join(storageRoot(), file.filePath), file.buffer, { flag: 'wx' });
}

export function cleanAttachments(files: PreparedAttachment[]): void {
  for (const file of files) {
    try {
      fs.unlinkSync(path.join(storageRoot(), file.filePath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

/** Database deletion has committed; a disk cleanup failure must not report the business write as failed. */
export function removeStoredAttachments(files: { filePath: string }[]): void {
  for (const file of files) {
    if (path.basename(file.filePath) !== file.filePath) continue;
    try {
      fs.unlinkSync(path.join(storageRoot(), file.filePath));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') console.warn('Case attachment cleanup failed:', code);
    }
  }
}
