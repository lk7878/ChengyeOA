import { useEffect, useState } from 'react';
import { Alert, Button, Input, List, Pagination, Space } from 'antd';
import Modal from '@/components/DraggableModal';
import { requestErrorMessage } from '@/api/errors';
import { get, post } from './api';

type TrashAction = 'archive' | 'restore' | 'purge';
const labels: Record<TrashAction, string> = { archive: '移入回收站', restore: '恢复', purge: '彻底删除' };

function trashError(error: unknown) {
  const response = (error as { response?: unknown } | null)?.response;
  return response ? requestErrorMessage(error) : '未收到服务器响应，请刷新列表核对结果。';
}

export function CancelledPaymentTrashAction({ id, version, action, paymentNo, disabled, onChanged }: {
  id: string;
  version: number;
  action: TrashAction;
  paymentNo?: string;
  disabled?: boolean;
  onChanged(): void;
}) {
  const [snapshot, setSnapshot] = useState<{ version: number; paymentNo?: string }>();
  const [confirmedNo, setConfirmedNo] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const purge = action === 'purge';
  const ready = !purge || !!snapshot?.paymentNo && confirmedNo.trim() === snapshot.paymentNo && !!reason.trim();

  async function submit() {
    if (!snapshot || !ready || busy) return;
    setBusy(true);
    setError('');
    try {
      await post('/payments/' + encodeURIComponent(id) + '/cancelled-trash/' + action, {
        version: snapshot.version,
        ...(purge ? { paymentNo: confirmedNo.trim(), reason: reason.trim() } : {}),
      });
      setSnapshot(undefined);
      onChanged();
    } catch (error) {
      setError(trashError(error));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <Button size="small" danger={action !== 'restore'} disabled={disabled} onClick={() => {
      setSnapshot({ version, paymentNo });
      setConfirmedNo('');
      setReason('');
      setError('');
    }}>{labels[action]}</Button>
    <Modal open={!!snapshot} title={labels[action] + '已取消收款'} okText={'确认' + labels[action]}
      cancelText="返回" confirmLoading={busy} okButtonProps={{ danger: action !== 'restore', disabled: !ready }}
      onOk={() => void submit()} onCancel={() => { if (!busy) setSnapshot(undefined); }}>
      {action === 'archive' && <p>收款将从明细表移入记录回收站，恢复后仍是已取消状态。</p>}
      {action === 'restore' && <p>收款将恢复到明细表，状态仍为已取消。</p>}
      {purge && <Space direction="vertical" style={{ width: '100%' }}>
        <Alert type="warning" showIcon title="彻底删除后无法恢复。系统保留收款编号、操作人、时间和删除原因。" />
        <p>请核对并输入收款编号 <strong>{snapshot?.paymentNo}</strong>。</p>
        <Input aria-label="确认收款编号" value={confirmedNo} onChange={e => setConfirmedNo(e.target.value)} maxLength={100} disabled={busy} />
        <Input.TextArea aria-label="彻底删除原因" placeholder="填写删除原因" value={reason} onChange={e => setReason(e.target.value)} maxLength={500} showCount disabled={busy} />
      </Space>}
      {error && <Alert type="error" title={error} showIcon />}
    </Modal>
  </>;
}

interface TrashItem {
  id: string;
  paymentNo: string;
  deletedAt: string;
  version: number;
  canPurge: boolean;
}

export function CancelledPaymentTrashPanel({ revision, onChanged }: { revision: number; onChanged(): void }) {
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<{ items: TrashItem[]; total: number }>({ items: [], total: 0 });
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void get<typeof result>('/payments/cancelled-trash?page=' + page).then(data => {
      if (!active) return;
      setResult(data);
      setError('');
      if (page > 1 && data.items.length === 0) setPage(Math.max(1, Math.ceil(data.total / 20)));
    }).catch(error => {
      if (!active) return;
      setResult({ items: [], total: 0 });
      setError(trashError(error));
    });
    return () => { active = false; };
  }, [page, revision]);

  return <section aria-label="本人已取消收款">
    <h3>本人已取消收款</h3>
    {error && <Alert type="error" title={error} showIcon />}
    <List dataSource={result.items} locale={{ emptyText: '没有已取消的收款记录' }} renderItem={item => (
      <List.Item key={item.id}>
        <Space direction="vertical" size={0}>
          <strong>{item.paymentNo}</strong>
          <span>{new Date(item.deletedAt).toLocaleString()}</span>
        </Space>
        <Space>
          <CancelledPaymentTrashAction id={item.id} version={item.version} action="restore" onChanged={onChanged} />
          {item.canPurge && <CancelledPaymentTrashAction id={item.id} version={item.version} paymentNo={item.paymentNo} action="purge" onChanged={onChanged} />}
        </Space>
      </List.Item>
    )} />
    {result.total > 20 && <Pagination current={page} pageSize={20} total={result.total} onChange={setPage} showSizeChanger={false} />}
  </section>;
}
