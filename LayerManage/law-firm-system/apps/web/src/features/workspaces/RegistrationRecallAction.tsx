import { useState } from 'react';
import { Link } from 'react-router';
import { Alert, Button, Input } from 'antd';
import Modal from '@/components/DraggableModal';
import { errorMessage, post } from './api';
export interface RecallInfo { tableId: string; caseId: string; registrationId: string; version: number; blockedReason: string | null; relatedRecords?: { tableId: string; recordId: string; tableName: string; reason: string }[] }
export default function RegistrationRecallAction({ info, onChanged }: { info?: RecallInfo | null; onChanged(): void | Promise<void> }) {
  const [open, setOpen] = useState(false), [reason, setReason] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  if (!info) return null;
  async function save() {
    if (!info || !reason.trim()) return;
    setBusy(true); setError('');
    try {
      await post(`/tables/${info.tableId}/records/${info.caseId}/case-registration/recall`, { registrationId: info.registrationId, version: info.version, reason: reason.trim() });
      setOpen(false); await onChanged();
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  return <>
    <Button danger onClick={() => { setOpen(true); setReason(''); setError(''); }}>撤销通过并退回修改</Button>
    <Modal title="撤销案件登记审批" open={open} onCancel={() => !busy && setOpen(false)} onOk={() => void save()} okText="确认撤销并退回" cancelText="取消" confirmLoading={busy} okButtonProps={{ danger: true, disabled: !!info.blockedReason || !reason.trim() }}>
      <p>撤销后，案件退回修改，财务待办和盖章待办同步暂停。修改后需重新提交登记审批。</p>
      <p>原审批、合同编号、签署记录及附件保留；此操作不会作废已签署合同。</p>
      {info.blockedReason ? <Alert type="warning" title={info.blockedReason} /> : <Input.TextArea aria-label="撤销审批原因" placeholder="填写退回修改的原因" maxLength={500} showCount value={reason} onChange={e => setReason(e.target.value)} />}
      {info.relatedRecords?.map(r => <p key={r.recordId}><Link to={`/cases?table=${encodeURIComponent(r.tableId)}&record=${encodeURIComponent(r.recordId)}`}>{r.tableName}：{r.reason}</Link></p>)}
      {error && <Alert type="error" title={error} />}
    </Modal>
  </>;
}
