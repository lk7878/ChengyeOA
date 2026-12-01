import { useState } from 'react';
import { Alert, Button, Input } from 'antd';
import { paymentApi } from '@/api/payment';
import { requestErrorMessage } from '@/api/errors';
import Modal from '@/components/DraggableModal';

export default function PendingPaymentCancelAction({ id, version, disabled, onCancelled }: {
  id: string;
  version: number;
  disabled?: boolean;
  onCancelled(): void;
}) {
  const [requestVersion, setRequestVersion] = useState<number>();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function cancel() {
    if (requestVersion === undefined || !reason.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await paymentApi.cancel(id, { version: requestVersion, reason: reason.trim() });
      setRequestVersion(undefined);
      onCancelled();
    } catch (e) {
      setError(requestErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <Button size="small" danger disabled={disabled} onClick={() => {
      setRequestVersion(version);
      setReason('');
      setError('');
    }}>取消待确认收款</Button>
    <Modal title="取消待确认收款" open={requestVersion !== undefined}
      okText="确认取消收款" cancelText="返回" confirmLoading={busy}
      okButtonProps={{ danger: true, disabled: !reason.trim() }}
      onOk={() => void cancel()} onCancel={() => { if (!busy) setRequestVersion(undefined); }}>
      <p>取消后保留原单据和操作记录，金额从待确认收款中移除。</p>
      <Input.TextArea aria-label="取消原因" placeholder="填写取消原因" value={reason}
        onChange={e => setReason(e.target.value)} maxLength={500} showCount disabled={busy} />
      {error && <Alert type="error" title={error} showIcon />}
    </Modal>
  </>;
}
