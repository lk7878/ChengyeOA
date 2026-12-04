import { Fragment, type ReactNode } from 'react';
import OfficeCasePicker from '../../Office/OfficeCasePicker';
import FilePreviewButton from '@/features/files/FilePreviewButton';
import RecordPicker, { type RefundReference } from './RelationPicker';
import type { RelationSnapshots } from '../../../../../server/app/domain/workflow/relation-display';
import { Button, DatePicker, Input, InputNumber, Select, Space, Upload, message } from 'antd';
import dayjs from 'dayjs';
import {
  calculate,
  matches,
  leaveDateFields,
  leaveDateRange,
  upload,
  download,
  errorText,
  type FormField,
  type Values,
  type Option,
} from './api';

export { default as RecordPicker } from './RelationPicker';
export default function WorkflowForm({
  fields,
  values,
  onChange,
  editable,
  users,
  instanceId,
  relationSnapshots,
  onRefundReady,
  refundAmendment,
  afterContractAmount,
  preview = false,
}: {
  fields: FormField[];
  values: Values;
  onChange: (v: Values) => void;
  editable: string[];
  users: Option[];
  instanceId?: string;
  relationSnapshots?: RelationSnapshots;
  onRefundReady?: (reference: RefundReference | undefined) => void;
  refundAmendment?: { values: Record<string, unknown>; onChange: (changes: Record<string, unknown>) => void };
  afterContractAmount?: ReactNode;
  preview?: boolean;
}) {
  const leaveRule = leaveDateFields(fields);
  const leave = leaveRule && [leaveRule.start, leaveRule.end].some(key => editable.includes(key)) ? leaveRule : undefined;
  const range = leave && leaveDateRange(leave, values);
  let display = leave && range ? { ...values, [leave.days]: range.days } : values;
  try {
    display = calculate(fields, display);
  } catch {
    /* Invalid intermediate input stays editable. */
  }
  const change = (key: string, value: unknown) => {
    const next = { ...values, [key]: value };
    if (leave) next[leave.days] = leaveDateRange(leave, next).days;
    onChange(next);
  };
  return (
    <div className="wf-form">
      {fields
        .filter((f) => matches(f.visibleWhen, display))
        .map((f) => {
          const disabled = !editable.includes(f.key) || f.key === leave?.days || ['formula', 'moneyUpper'].includes(f.type),
            value = display[f.key];
          let control;
          if (f.businessLookup === 'case') control = <OfficeCasePicker value={typeof value === 'string' ? value : undefined} onChange={v=>change(f.key,v)} disabled={disabled || preview}/>;
          else switch (f.type) {
            case 'number':
              control = (
                <InputNumber
                  aria-label={f.label}
                  placeholder={f.placeholder}
                  style={{ width: '100%' }}
                  disabled={disabled}
                  value={value as number}
                  onChange={(v) => change(f.key, v)}
                />
              );
              break;
            case 'date': {
              const start = leave && f.key === leave.end ? values[leave.start] : undefined;
              control = (
                <DatePicker
                  aria-label={f.label}
                  placeholder={f.placeholder ?? (leave && (f.key === leave.start || f.key === leave.end) ? '请选择日期' : undefined)}
                  disabledDate={typeof start === 'string' ? day => day.format('YYYY-MM-DD') < start : undefined}
                  status={leave?.end === f.key && range?.error ? 'error' : undefined}
                  style={{ width: '100%' }}
                  disabled={disabled}
                  value={value ? dayjs(String(value)) : null}
                  onChange={(d) => change(f.key, d?.format('YYYY-MM-DD') ?? null)}
                />
              );
              break;
            }
            case 'select':
            case 'multi':
              control = (
                <Select
                  placeholder={f.placeholder}
                  style={{ width: '100%' }}
                  disabled={disabled}
                  allowClear
                  mode={f.type === 'multi' ? 'multiple' : undefined}
                  value={value as string & string[]}
                  onChange={(v) => change(f.key, v ?? null)}
                  options={f.options?.map((v) => ({ value: v, label: v }))}
                />
              );
              break;
            case 'user':
              control = (
                <Select
                  style={{ width: '100%' }}
                  disabled={disabled}
                  showSearch
                  optionFilterProp="label"
                  value={value as string}
                  onChange={(v) => change(f.key, v)}
                  options={users.map((u) => ({ value: u.id, label: u.name }))}
                />
              );
              break;
            case 'relation':
              control =
                !preview && f.tableId ? (
                  <RecordPicker
                    key={f.key + f.tableId}
                    field={f}
                    saved={relationSnapshots?.[f.key]}
                    onRefundReady={onRefundReady}
                    refundAmendment={refundAmendment}
                    tableId={f.tableId}
                    disabled={disabled}
                    value={value as string}
                    onChange={(v) => change(f.key, v ?? null)}
                  />
                ) : (
                  <Input disabled placeholder={preview ? '选择有权访问的业务记录' : '先配置关联表'} />
                );
              break;
            case 'file':
              control = (
                <Space direction="vertical">
                  {(Array.isArray(value) ? (value as string[]) : []).map((id, index) => (
                    <Space key={id}>
                      <FilePreviewButton name={`附件 ${index + 1}`} url={`/api/v1/workflows/files/${id}${instanceId ? '?instance=' + encodeURIComponent(instanceId) : ''}`}>预览附件 {index + 1}</FilePreviewButton>
                      <Button
                        onClick={() => download(id, instanceId).catch((e) => message.error(errorText(e)))}
                      >
                        下载附件 {index + 1}
                      </Button>
                      {!disabled && (
                        <Button
                          danger
                          onClick={() =>
                            change(
                              f.key,
                              (value as string[]).filter((x) => x !== id),
                            )
                          }
                        >
                          移除
                        </Button>
                      )}
                    </Space>
                  ))}
                  {!disabled && !preview && (
                    <Upload
                      accept=".pdf,.png,.jpg,.jpeg,.webp,.docx,.xlsx"
                      showUploadList={false}
                      beforeUpload={(file) => {
                        if (file.size > 10 * 1024 * 1024) {
                          message.error('附件不能超过10MB');
                          return false;
                        }
                        upload(file)
                          .then((r) => change(f.key, [...(Array.isArray(value) ? value : []), r.id]))
                          .catch((e) => message.error(errorText(e)));
                        return false;
                      }}
                    >
                      <Button>上传附件（≤10MB）</Button>
                    </Upload>
                  )}
                  {preview && <Button disabled>上传附件（预览不上传）</Button>}
                </Space>
              );
              break;
            case 'detail':
              control = (
                <div className={'wf-details ' + (f.layout === 'horizontal' ? 'horizontal' : 'vertical')}>
                  {(Array.isArray(value) ? (value as Values[]) : []).map((row, index) => (
                    <div className="wf-detail-row" key={index}>
                      <strong>明细 {index + 1}</strong>
                      <WorkflowForm
                        fields={f.children ?? []}
                        values={row}
                        users={users}
                        preview={preview}
                        editable={disabled ? [] : (f.children ?? []).map((c) => c.key)}
                        onChange={(v) =>
                          change(
                            f.key,
                            (value as Values[]).map((r, i) => (i === index ? v : r)),
                          )
                        }
                      />
                      {!disabled && (
                        <Button
                          danger
                          onClick={() =>
                            change(
                              f.key,
                              (value as Values[]).filter((_, i) => i !== index),
                            )
                          }
                        >
                          删除此行
                        </Button>
                      )}
                    </div>
                  ))}
                  {!disabled && (
                    <Button
                      disabled={Array.isArray(value) && value.length >= 200}
                      onClick={() => change(f.key, [...(Array.isArray(value) ? value : []), {}])}
                    >
                      增加明细行
                    </Button>
                  )}
                </div>
              );
              break;
            case 'textarea':
              control = (
                <Input.TextArea
                  placeholder={f.placeholder}
                  rows={3}
                  disabled={disabled}
                  maxLength={f.maxLength ?? 2000}
                  value={value as string}
                  onChange={(e) => change(f.key, e.target.value)}
                />
              );
              break;
            default:
              control = (
                <Input
                  aria-label={f.label}
                  placeholder={f.placeholder}
                  disabled={disabled}
                  maxLength={f.maxLength ?? 2000}
                  value={value == null ? '' : String(value)}
                  onChange={(e) => change(f.key, e.target.value)}
                />
              );
          }
          return (
            <Fragment key={f.key}><div className="wf-field">
              <label>
                {(f.required || (f.requiredWhen && matches(f.requiredWhen, display))) && (
                  <span style={{ color: '#d4380d' }}>* </span>
                )}
                {f.label}
                {disabled && <small> · 只读</small>}
              </label>
              {control}
              {leave?.end === f.key && range?.error && <p className="wf-field-help" role="alert">{range.error}</p>}
              {leave?.days === f.key && <p className="wf-field-help">按自然日自动计算，含开始和结束日期。</p>}
              {f.description && <p className="wf-field-help">{f.description}</p>}
            </div>{['contractAmount', 'confirmedContractAmount'].includes(f.key) && afterContractAmount}</Fragment>
          );
        })}
      {!fields.some(f => ['contractAmount', 'confirmedContractAmount'].includes(f.key) && matches(f.visibleWhen, display)) && afterContractAmount}
    </div>
  );
}
