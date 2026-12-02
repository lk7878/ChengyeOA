import { useEffect, useState } from 'react';
import { Alert, Button, Empty, Flex, Form, Input, Popconfirm, Select, Space, Spin, Tag } from 'antd';
import Modal from '@/components/DraggableModal';
import { get, post } from '@/features/workspaces/api';
import { payError, payUrl } from './case-pay-types';
import { SettlementRecipient } from './SettlementRecipient';

type Sharing = {
  version: number;
  canShareEdits: boolean;
  shares: {
    userId: string;
    username: string;
    name: string | null;
    expiresAt: string;
    canEdit: boolean;
    status: 'ACTIVE' | 'EXPIRED' | 'DISABLED';
  }[];
};
type SharingForm = { userId: string; mode: 'read' | 'edit'; expiresAt: string };

export function SettlementSharing({ settlementId, caseNo, close, changed }: {
  settlementId: string; caseNo: string; close: () => void; changed: () => void;
}) {
  const [form] = Form.useForm<SharingForm>();
  const [sharing, setSharing] = useState<Sharing>();
  const [adding, setAdding] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [fetchError, setFetchError] = useState('');
  const [mutationError, setMutationError] = useState('');
  const [revision, setRevision] = useState(0);
  const path = payUrl + '/' + encodeURIComponent(settlementId);
  const reload = () => {
    setLoading(true);
    setFetchError('');
    setRevision(value => value + 1);
  };

  useEffect(() => {
    let active = true;
    get<Sharing>(path + '/shares')
      .then(info => { if (active) setSharing(info); })
      .catch(error => {
        if (active) {
          setSharing(undefined);
          setFetchError(payError(error));
        }
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [path, revision]);

  async function update(action: 'share' | 'unshare', userId: string, values?: SharingForm) {
    if (!sharing || busy || loading) return;
    setBusy(true);
    setMutationError('');
    try {
      await post(path + '/action', {
        action, userId, version: sharing.version,
        ...(values && { canEdit: values.mode === 'edit', expiresAt: new Date(values.expiresAt).toISOString() }),
      });
      if (values) {
        form.resetFields();
        setAdding(false);
      }
      changed();
    } catch (error) {
      setMutationError(payError(error));
    } finally {
      reload();
      setBusy(false);
    }
  }

  return (
    <Modal open title={'共享设置 · ' + caseNo} onCancel={close} footer={null}
      width={640} styles={{ body: { maxHeight: '72vh', overflowY: 'auto' } }}>
      {fetchError && <Alert type="error" title={fetchError}
        action={<Button size="small" onClick={reload}>重试</Button>} />}
      {mutationError && <Alert type="error" title={mutationError} />}
      <Spin spinning={loading}>
        {sharing && <>
          {sharing.shares.length ? (
            <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 16px' }}>
              {sharing.shares.map(entry => {
                const displayName = entry.name && entry.name !== entry.username
                  ? entry.name + '（' + entry.username + '）' : entry.username;
                return <li key={entry.userId} style={{ paddingBlock: 8 }}>
                  <Flex align="center" justify="space-between" gap={8} wrap>
                    <Space direction="vertical" size={4}>
                      <strong>{displayName}</strong>
                      <Space wrap>
                        <Tag>{entry.canEdit ? '草稿协作编辑' : '仅查看本人分配'}</Tag>
                        {entry.status !== 'ACTIVE' && <Tag>{entry.status === 'EXPIRED' ? '已到期' : '账号已停用'}</Tag>}
                        <time dateTime={entry.expiresAt}>到期 {new Date(entry.expiresAt).toLocaleString('zh-CN', { hour12: false })}</time>
                      </Space>
                    </Space>
                    <Popconfirm title={'撤销 ' + displayName + ' 的共享？'}
                      description="确认后将收回这次共享授予的访问权限。"
                      okText="撤销共享" cancelText="取消" okButtonProps={{ danger: true }}
                      onConfirm={() => update('unshare', entry.userId)}>
                      <Button danger type="link" disabled={busy || loading} aria-label={'撤销 ' + displayName + ' 的共享'}>
                        撤销共享
                      </Button>
                    </Popconfirm>
                  </Flex>
                </li>;
              })}
            </ul>
          ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚未共享此结算单" />}
          {adding ? (
            <Form form={form} layout="vertical" initialValues={{ mode: 'read' }}
              onFinish={values => update('share', values.userId, values)}>
              <Form.Item name="userId" label="接收账号" rules={[{ required: true, message: '请选择接收账号' }]}>
                <SettlementRecipient settlementId={settlementId} />
              </Form.Item>
              <Form.Item name="mode" label="共享权限"
                extra={sharing.canShareEdits ? '草稿协作编辑允许查看和修改整张草稿。' : undefined}>
                <Select options={[
                  { value: 'read', label: '仅查看本人分配' },
                  ...(sharing.canShareEdits ? [{ value: 'edit', label: '草稿协作编辑' }] : []),
                ]} />
              </Form.Item>
              <Form.Item name="expiresAt" label="共享截止时间" rules={[{ required: true, message: '请选择共享截止时间' }]}>
                <Input type="datetime-local" />
              </Form.Item>
              <Space>
                <Button type="primary" htmlType="submit" loading={busy} disabled={loading}>保存共享</Button>
                <Button onClick={() => { form.resetFields(); setAdding(false); }} disabled={busy}>取消</Button>
              </Space>
            </Form>
          ) : <Button type="primary" onClick={() => setAdding(true)} disabled={busy || loading}>新增共享</Button>}
        </>}
      </Spin>
    </Modal>
  );
}
