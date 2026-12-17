import Table from '@/components/ResizableTable';
import { useEffect, useState } from 'react';
import { Alert, Button, Form, Input, Select, Space, Tag, message } from 'antd';
import Modal from '@/components/DraggableModal';
import { performanceApi } from '@/api/organization';
import { integrationApi, type HrPayrollBonus, type PayrollBatch } from '@/api/business-integration';
import { requestErrorMessage } from '@/api/errors';
import type { Performance } from '@/types';

const bonusStatus: Record<string, string> = { CONFIRMED: '待入薪', IN_PAYROLL: '已入薪', PAID: '已发放' };
export function PerformanceBonusConfirm({ row, saved }: { row: Performance; saved: () => void }) {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [options, setOptions] = useState<{ id: string; label: string }[]>([]);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void performanceApi.bonusFinanceOptions().then(r => { if (alive) setOptions(r.data); }).catch(e => { if (alive) setError(requestErrorMessage(e)); });
    return () => { alive = false; };
  }, [open]);
  if (row.payrollBonus) return <Tag color="blue">人事奖金：{bonusStatus[row.payrollBonus.status]} · {row.payrollBonus.payPeriod} · {row.payrollBonus.amount} 元</Tag>;
  if (row.status !== 'CONFIRMED' || !(Number(row.bonus) > 0)) return null;
  return <>
    <Button onClick={() => { setError(''); setOpen(true); }}>确认奖金入薪</Button>
    {open && <Modal open title="确认人事考核奖金" footer={null} closable={!busy} onCancel={() => { if (!busy) setOpen(false); }}>
      <p>{row.employee?.name} · 考核周期 {row.period} · 奖金 {row.bonus} 元</p>
      <Alert type="info" showIcon title="确认后交由指定财务核对入薪，计入工资表“其他应发”。请选择实际发薪月份，确认后奖金金额及月份将锁定。" />
      {error && <Alert type="error" title={error} />}
      <Form layout="vertical" initialValues={{ payPeriod: /^\d{4}-\d{2}$/.test(row.period) ? row.period : undefined }} onFinish={async (values: { payPeriod: string; financeUserId: string }) => {
        if (busy) return;
        setBusy(true); setError('');
        try { await performanceApi.confirmBonus(row.id, { ...values, version: row.version }); message.success('奖金已确认，待财务入薪'); setOpen(false); saved(); }
        catch (e) { setError(requestErrorMessage(e)); } finally { setBusy(false); }
      }}>
        <Form.Item label="入薪月份" name="payPeriod" rules={[{ required: true, message: '请选择入薪月份' }]}><Input type="month" /></Form.Item>
        <Form.Item label="财务经办人" name="financeUserId" rules={[{ required: true, message: '请选择财务经办人' }]}>
          <Select showSearch optionFilterProp="label" placeholder="选择工资经办人" options={options.map(o => ({ value: o.id, label: o.label }))} />
        </Form.Item>
        <Button htmlType="submit" type="primary" loading={busy}>确认并交财务核对</Button>
      </Form>
    </Modal>}
  </>;
}

const columns = [
  { title: '员工编号', dataIndex: 'employeeNo' }, { title: '姓名', dataIndex: 'employeeName' },
  { title: '考核周期', key: 'period', render: (_: unknown, r: HrPayrollBonus) => r.performance?.period ?? '—' },
  { title: '奖金（元）', dataIndex: 'amount' },
];
export function ImportHrBonuses({ batch, close, saved }: { batch: PayrollBatch; close: () => void; saved: () => void }) {
  const [rows, setRows] = useState<HrPayrollBonus[]>([]), [ids, setIds] = useState<React.Key[]>([]);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    void integrationApi.hrBonusCandidates(batch.id).then(r => { if (alive) setRows(r.data); })
      .catch(e => { if (alive) setError(requestErrorMessage(e)); }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [batch.id]);
  const cents = rows.filter(r => ids.includes(r.performanceId)).reduce((sum, r) => sum + Math.round(Number(r.amount) * 100), 0);
  return <Modal open title="导入人事考核奖金" width={760} okText="核对无误，导入并重算" cancelText="取消" confirmLoading={busy}
    okButtonProps={{ disabled: loading || !ids.length }} closable={!busy} onCancel={() => { if (!busy) close(); }} onOk={async () => {
      if (busy || !ids.length) return;
      setBusy(true); setError('');
      try { await integrationApi.importHrBonuses(batch.id, { version: batch.version, ids: ids.map(String) }); message.success('人事奖金已入薪，应发与实发金额已重算保存'); saved(); }
      catch (e) { setError(requestErrorMessage(e)); } finally { setBusy(false); }
    }}>
    <p>{batch.title} · 入薪月份 {batch.period}</p>
    <Alert type="info" showIcon title="保留原有“其他应发”，按员工编号叠加本次奖金并重算应发、实发。" description="如同时有案件绩效，请先导入案件绩效，再一次选齐本批人事奖金。列表仅显示人事已确认、指定给您、当月尚未入薪的奖金。" />
    {error && <Alert type="error" title={error} />}
    <Table size="small" rowKey="performanceId" dataSource={rows} loading={loading} columns={columns} scroll={{ x: 550 }}
      rowSelection={{ selectedRowKeys: ids, onChange: setIds, getCheckboxProps: () => ({ disabled: busy }) }}
      locale={{ emptyText: '暂无符合条件的奖金，请由人事确认奖金、入薪月份及财务经办人。' }} />
    <p>已选 {ids.length} 笔，合计 {(cents / 100).toFixed(2)} 元。</p>
  </Modal>;
}

export function HrBonusDetails({ batch, close, saved, canUpdate }: { batch: PayrollBatch; close: () => void; saved: () => void; canUpdate: boolean }) {
  const [busy, setBusy] = useState(false), [confirming, setConfirming] = useState(false), [error, setError] = useState('');
  return <Modal open title="人事奖金入薪明细" width={760} footer={null} closable={!busy} onCancel={() => { if (!busy) close(); }}>
    <p>{batch.title} · {batch.period}</p>
    {error && <Alert type="error" title={error} />}
    <Table size="small" rowKey="performanceId" dataSource={batch.hrBonuses} columns={[...columns, { title: '状态', dataIndex: 'status', render: (s: string) => bonusStatus[s] ?? s }]} scroll={{ x: 600 }} />
    {canUpdate && batch.canReleaseHrBonuses && <>
      {confirming && <Alert type="warning" title={batch.instance ? '撤销后奖金可重新入薪。已提交的工资附件保留原快照，请另建工资草稿办理。' : '将撤销本批全部人事奖金，恢复导入前的工资文件，原有其他应发和案件绩效均保留。'} />}
      <Space style={{ marginTop: 16 }}>
        <Button danger loading={busy} onClick={async () => {
          if (!confirming) { setConfirming(true); return; }
          if (busy) return;
          setBusy(true); setError('');
          try { await integrationApi.releaseHrBonuses(batch.id, batch.version); message.success('人事奖金入薪已撤销'); saved(); }
          catch (e) { setError(requestErrorMessage(e)); } finally { setBusy(false); }
        }}>{confirming ? '确认撤销全部人事奖金入薪' : '撤销人事奖金入薪'}</Button>
        {confirming && <Button disabled={busy} onClick={() => setConfirming(false)}>取消</Button>}
      </Space>
    </>}
  </Modal>;
}
