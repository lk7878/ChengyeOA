import { useState } from 'react';
import { Alert, Button, Form, Input, Select, Space, Tag } from 'antd';
import Modal from '@/components/DraggableModal';
import Table from '@/components/ResizableTable';
import { post } from '@/features/workspaces/api';
import { amountInCents, displayCents, payError, payUrl, type PayAdjustment, type PayView, type Settlement } from './case-pay-types';

export const adjustmentStatus: Record<string, string> = {
  SUBMITTED: '待财务核对', REVIEW: '待专项审核', APPROVED: '待入薪',
  IN_PAYROLL: '已入工资表', RECORDED: '已登记发放', RETURNED: '已退回',
};

export type AdjustmentEntry = PayAdjustment & { row: Settlement };

export function adjustmentAmount(row: PayAdjustment) {
  return displayCents(row.changes.reduce((amount, line) => amount + amountInCents(line.amount), 0n));
}

export function AdjustmentRecords({ entries, view, onAction, columnWidthsKey }: {
  entries: AdjustmentEntry[];
  view: PayView;
  onAction: (entry: AdjustmentEntry, action: string, title: string) => void;
  columnWidthsKey: string;
}) {
  return <Table size="small" rowKey="id" dataSource={entries} columnWidthsKey={columnWidthsKey}
    expandable={{ expandedRowRender: entry => <>
      <p>{entry.reason}</p>
      {entry.changes.map(line => <p key={line.employeeId}>{line.name} · {line.amount} 元 · {line.reason}</p>)}
    </> }}
    columns={[
      { title: '案件', key: 'case', width: 210, minWidth: 144, render: (_, entry) => entry.row.snapshot.source.caseNo },
      { title: '调整月份', dataIndex: 'period', width: 124, minWidth: 104 },
      { title: '调整合计（元）', key: 'amount', width: 145, minWidth: 126, render: (_, entry) => adjustmentAmount(entry) },
      { title: '状态', key: 'status', width: 128, minWidth: 100, render: (_, entry) => <Tag>{adjustmentStatus[entry.status]}</Tag> },
      { title: '操作', key: 'actions', width: 200, minWidth: 112, render: (_, entry) => {
        const batch = view.batches.find(item => item.id === entry.payrollId);
        const button = (action: string, title: string) =>
          <Button size="small" onClick={() => onAction(entry, action, title)}>{title}</Button>;
        return <Space wrap>
          {entry.status === 'SUBMITTED' && entry.canConfirm && button('finance-confirm', '财务核对')}
          {entry.status === 'REVIEW' && entry.canReview && button('approve', '专项审核通过')}
          {(entry.row.canFinance && ['SUBMITTED', 'APPROVED', 'REVIEW'].includes(entry.status) ||
            entry.canReview && entry.status === 'REVIEW') && button('return', '退回调整')}
          {entry.row.canFinance && entry.status === 'IN_PAYROLL' && batch?.status === 'APPROVED' && button('record', '登记已发放')}
          {entry.row.canFinance && entry.status === 'IN_PAYROLL' && batch?.owner &&
            view.canImportPayroll && ['DRAFT', 'REJECTED', 'WITHDRAWN'].includes(batch.status) && button('release', '撤销整批入薪')}
        </Space>;
      } },
    ]} />;
}

export function AdjustmentDialog({ row, view, entry, action, title, period, close, saved }: {
  row: Settlement; view: PayView; entry?: AdjustmentEntry; action: string; title: string;
  period: string; close: () => void; saved: (period?: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const people = new Map((row.teamId ? [] : view.directory).map(person =>
    [person.id, { value: person.id, label: person.name + ' · ' + person.employeeNo }]));
  const priorChanges = (row.adjustments ?? []).filter(entry => entry.status === 'RECORDED').flatMap(entry => entry.changes);
  for (const line of [...row.lines, ...priorChanges]) {
    people.set(line.employeeId, { value: line.employeeId, label: line.name + ' · ' + line.employeeNo });
  }
  const options = [...people.values()];
  return <Modal open width={680} title={title + ' · ' + row.snapshot.source.caseNo} footer={null} onCancel={close}>
    {error && <Alert type="error" title={error} />}
    <Form layout="vertical" initialValues={{ period, changes: [{}] }} onFinish={async values => {
      setBusy(true);
      setError('');
      try {
        if (action === 'release') {
          await post(payUrl + '/payroll/' + entry?.payrollId + '/release', {
            version: view.batches.find(batch => batch.id === entry?.payrollId)?.version,
          });
        } else {
          await post(payUrl + '/' + row.id + '/adjustment',
            { ...values, action, id: entry?.id, version: entry?.version, ...(action === 'record' ? { payrollId: entry?.payrollId } : {}) });
        }
        saved(action === 'create' ? values.period : undefined);
      } catch (failure) {
        setError(payError(failure));
      } finally {
        setBusy(false);
      }
    }}>
      {action === 'create' && <>
        <p>只填本次差额，补发填正数，扣减填负数。审核通过后可导入调整月份的工资草稿。</p>
        <Form.Item name="period" label="调整月份" rules={[{ required: true }]}>
          <Input type="month" />
        </Form.Item>
        <Form.List name="changes">
          {(fields, { add, remove }) => <>
            {fields.map(field => <Space wrap key={field.key}>
              <Form.Item name={[field.name, 'employeeId']} label="人员" rules={[{ required: true }]}>
                <Select style={{ minWidth: 150 }} options={options} showSearch optionFilterProp="label" />
              </Form.Item>
              <Form.Item name={[field.name, 'amount']} label="调整金额（元）" rules={[{ required: true }]}>
                <Input inputMode="decimal" />
              </Form.Item>
              <Form.Item name={[field.name, 'reason']} label="明细原因" rules={[{ required: true }]}>
                <Input maxLength={300} />
              </Form.Item>
              <Button danger onClick={() => remove(field.name)}>移除</Button>
            </Space>)}
            <Button onClick={() => add()}>添加调整人员</Button>
          </>}
        </Form.List>
      </>}
      {action === 'release'
        ? <p>确认撤销该批次的整笔导入，结算单和调整记录会恢复至待入薪。</p>
        : <Form.Item name="reason" label={action === 'create' ? '调整原因' : '办理意见'} rules={[{ required: true }]}>
          <Input.TextArea rows={3} maxLength={300} />
        </Form.Item>}
      <Button type="primary" htmlType="submit" loading={busy}>确认</Button>
    </Form>
  </Modal>;
}
