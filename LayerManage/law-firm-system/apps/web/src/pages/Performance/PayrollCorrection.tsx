import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Descriptions, Form, Input, Space, Spin, message } from 'antd';
import { Link } from 'react-router';
import Modal from '@/components/DraggableModal';
import Table from '@/components/ResizableTable';
import { integrationApi, type PayrollBatch, type PayrollVoidReview } from '@/api/business-integration';
import { requestErrorMessage } from '@/api/errors';

const statusLabels = {
  PENDING: '作废审核中',
  APPROVED: '已作废',
  REJECTED: '作废申请已驳回',
  WITHDRAWN: '作废申请已撤回',
};

const dateLabel = (value: string) => new Date(value).toLocaleString('zh-CN');

export function PayrollCorrectionRequest({ batch, close, saved }: {
  batch: PayrollBatch; close: () => void; saved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <Modal open title={`申请作废并更正 · ${batch.title}（${batch.period}）`} footer={null}
    closable={!busy} onCancel={() => { if (!busy) close(); }}>
    <Form layout="vertical" onFinish={async (values: { reason: string; confirmedUnpaid: boolean }) => {
      setBusy(true);
      setError('');
      try {
        await integrationApi.submitPayrollVoid(batch.id, { ...values, version: batch.version });
        message.success('已提交原工资审批人审核');
        saved();
      } catch (cause) {
        setError(requestErrorMessage(cause));
      } finally {
        setBusy(false);
      }
    }}>
      {error && <Alert type="error" title={error} />}
      <p>提交后暂停登记发放。原工资审批人全部确认后，系统会保留原审批，退回原入薪记录，并生成更正草稿。</p>
      <Form.Item label="作废原因" name="reason" rules={[{ required: true, whitespace: true, message: '请填写作废原因' }]}>
        <Input.TextArea rows={3} maxLength={300} />
      </Form.Item>
      <Form.Item name="confirmedUnpaid" valuePropName="checked" rules={[{
        validator: (_, value) => value === true ? Promise.resolve() : Promise.reject(new Error('请先核对实际付款情况')),
      }]}>
        <Checkbox>已核对银行付款和发放记录，确认整批实际未发放</Checkbox>
      </Form.Item>
      <Button type="primary" htmlType="submit" loading={busy}>提交作废审批</Button>
    </Form>
  </Modal>;
}

export function PayrollCorrectionHistory({ id, navigateTo, close }: {
  id: string; navigateTo: (id: string) => void; close: () => void;
}) {
  const [batch, setBatch] = useState<PayrollBatch>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void integrationApi.payrollDetail(id).then(response => {
      if (active) setBatch(response.data);
    }).catch(cause => {
      if (active) setError(requestErrorMessage(cause));
    });
    return () => { active = false; };
  }, [id]);
  const request = batch?.voidRequest;
  return <Modal open title={batch ? `更正记录 · ${batch.title}（${batch.period}）` : '更正记录'}
    onCancel={close} footer={<Button onClick={close}>关闭</Button>}>
    {error ? <Alert type="error" title={error} /> : !batch ? <Spin /> : (
      <Descriptions bordered size="small" column={1}>
        {batch.correctionOf && <Descriptions.Item label="原工资批次">
          <Button type="link" onClick={() => navigateTo(batch.correctionOf!.id)}>{batch.correctionOf.title} · {batch.correctionOf.period}</Button>
        </Descriptions.Item>}
        {batch.instance && <Descriptions.Item label="原审批">
          <Link to={`/approvals?instance=${batch.instance.id}`}>查看审批记录</Link>
        </Descriptions.Item>}
        {request && <>
          <Descriptions.Item label="状态">{statusLabels[request.status]}</Descriptions.Item>
          <Descriptions.Item label="申请人">{request.requesterName ?? '—'} · {dateLabel(request.createdAt)}</Descriptions.Item>
          <Descriptions.Item label="作废原因">{request.reason}</Descriptions.Item>
          <Descriptions.Item label="已审核">{request.approvedBy.length} / {request.reviewerIds.length}</Descriptions.Item>
          {request.decidedAt && <Descriptions.Item label="办理人及时间">
            {request.deciderName ?? '—'} · {dateLabel(request.decidedAt)}
          </Descriptions.Item>}
          {request.decisionReason && <Descriptions.Item label="办理意见">{request.decisionReason}</Descriptions.Item>}
          {request.replacement && <Descriptions.Item label="更正批次">
            <Button type="link" onClick={() => navigateTo(request.replacement!.id)}>{request.replacement.title} · {request.replacement.period}</Button>
          </Descriptions.Item>}
        </>}
      </Descriptions>
    )}
  </Modal>;
}

export function PayrollVoidInbox() {
  const [rows, setRows] = useState<PayrollVoidReview[]>([]);
  const [selection, setSelection] = useState<{ row: PayrollVoidReview; action: 'approve' | 'reject' }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void integrationApi.payrollVoidInbox().then(response => {
      if (active) setRows(response.data);
    }).catch(cause => {
      if (active) setError(requestErrorMessage(cause));
    });
    return () => { active = false; };
  }, [revision]);
  return <>
    {error && !selection && <Alert type="error" title={error} />}
    <Button onClick={() => { setError(''); setRevision(value => value + 1); }}>刷新工资作废申请</Button>
    <Table size="small" rowKey="id" dataSource={rows} locale={{ emptyText: '暂无指派给我的工资作废申请' }}
      columns={[
        { title: '工资表', dataIndex: 'title', width: 220 },
        { title: '工资月份', dataIndex: 'period', width: 112 },
        { title: '申请人', dataIndex: 'requestedBy', width: 140 },
        { title: '作废原因', dataIndex: 'reason', width: 250 },
        { title: '审核进度', width: 105, render: (_, row) => `${row.signed} / ${row.required}` },
        { title: '操作', width: 255, render: (_, row) => <Space wrap>
          {row.originalApprovalId && <Link to={`/approvals?role=PAYROLL_VOID&instance=${row.originalApprovalId}`}>原审批</Link>}
          {row.canReview ? <>
            <Button size="small" onClick={() => { setError(''); setSelection({ row, action: 'approve' }); }}>同意作废</Button>
            <Button size="small" onClick={() => { setError(''); setSelection({ row, action: 'reject' }); }}>驳回</Button>
          </> : <span>已同意，待其他审批人</span>}
        </Space> },
      ]} />
    {selection && <Modal open title={selection.action === 'approve' ? '同意作废工资批次' : '驳回工资作废申请'}
      onCancel={() => { if (!busy) setSelection(undefined); }} closable={!busy} footer={null}>
      <p>{selection.row.title} · {selection.row.period}</p>
      <p>{selection.row.reason}</p>
      {error && <Alert type="error" title={error} />}
      <Form layout="vertical" onFinish={async (values: { reason?: string; confirmedUnpaid?: boolean }) => {
        setBusy(true);
        setError('');
        try {
          const result = await integrationApi.decidePayrollVoid(selection.row.id, {
            ...values, action: selection.action, version: selection.row.version,
          });
          setSelection(undefined);
          setRevision(value => value + 1);
          message.success(result.data.status === 'APPROVED' ? '原批次已作废，更正草稿已生成' : '作废申请已处理');
        } catch (cause) {
          setError(requestErrorMessage(cause));
        } finally {
          setBusy(false);
        }
      }}>
        {selection.action === 'approve' ? <Form.Item name="confirmedUnpaid" valuePropName="checked" rules={[{
          validator: (_, value) => value === true ? Promise.resolve() : Promise.reject(new Error('请先核对实际付款情况')),
        }]}>
          <Checkbox>已核对并确认整批实际未发放</Checkbox>
        </Form.Item> : <Form.Item label="驳回原因" name="reason" rules={[{ required: true, whitespace: true }]}>
          <Input.TextArea rows={3} maxLength={300} />
        </Form.Item>}
        <Button type="primary" htmlType="submit" loading={busy}>确认办理</Button>
      </Form>
    </Modal>}
  </>;
}
