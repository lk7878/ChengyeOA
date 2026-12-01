import { useEffect, useState } from 'react';
import { Alert, Button, Descriptions, Form, Input, InputNumber, Space, Table, Tag, Upload } from 'antd';
import { Link, useSearchParams } from 'react-router';
import Modal from '@/components/DraggableModal';
import { get, post, authenticatedFetch } from '@/features/workspaces/api';
import { requestErrorMessage as errorMessage } from '@/api/errors';
import { useAuthStore } from '@/stores/authStore';

type Task = { id: string; caseNo: string; customerName: string; amount: string; contractNo: string | null; createdAt: string };
type Receipt = { id: string; paymentNo: string; amount: string; payerName: string; status: string; version: number; invoiceStatus: string; invoiceNo: string | null; invoiceFiles: { id: string; name: string }[] };
type Detail = { id: string; caseNo: string; amount: string; contractId: string | null; contractNo: string | null; contractStatus: string | null; snapshot: Record<string, string>; receipts: Receipt[] };
const status: Record<string, string> = { PENDING: '待核实到账', CONFIRMED: '已确认到账', VOIDED: '已冲销', CANCELLED: '已取消', REFUNDED: '已退款' };
export default function CaseFinanceTasks() {
  const [params] = useSearchParams();
  const [page, setPage] = useState(1), [search, setSearch] = useState(params.get('caseNo') || '');
  const [rows, setRows] = useState<Task[]>([]), [total, setTotal] = useState(0);
  const [detail, setDetail] = useState<Detail>(), [selected, setSelected] = useState<string | undefined>(params.get('task') || undefined);
  const [error, setError] = useState(''), [detailError, setDetailError] = useState(''), [busy, setBusy] = useState(false), [revision, refresh] = useState(0);
  const [operation, setOperation] = useState<{ kind: 'payment' | 'invoice' | 'confirm' | 'cancel'; receipt?: Receipt; key: string }>();
  const [actionError, setActionError] = useState(''), [files, setFiles] = useState<File[]>([]);
  const [form] = Form.useForm();
  const can = useAuthStore(s => s.hasPermission);
  useEffect(() => {
    let active = true;
    void get<{ items: Task[]; total: number }>(`/case-finance?page=${page}&keyword=${encodeURIComponent(search)}`).then(r => { if (active) { setRows(r.items); setTotal(r.total); setError(''); } }).catch(e => { if (active) { setError(errorMessage(e)); setRows([]); } });
    return () => { active = false; };
  }, [page, search, revision]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    void get<Detail>(`/case-finance/${selected}`).then(r => { if (active) { setDetail(r); setDetailError(''); } }).catch(e => { if (active) { setDetail(undefined); setOperation(undefined); setDetailError(errorMessage(e)); } });
    return () => { active = false; };
  }, [selected, revision]);
  // Withdrawn approvals must disappear from an already-open finance task list.
  useEffect(() => {
    const reload = () => { if (!busy && document.visibilityState !== 'hidden') refresh(n => n + 1); };
    const timer = window.setInterval(reload, 15000);
    window.addEventListener('focus', reload);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', reload); };
  }, [busy]);
  function start(kind: 'payment' | 'invoice' | 'confirm' | 'cancel', receipt?: Receipt) {
    form.resetFields(); form.setFieldsValue({ payerName: detail?.snapshot.payerName, paidAt: new Date().toISOString().slice(0, 10) });
    setFiles([]); setActionError(''); setOperation({ kind, receipt, key: crypto.randomUUID() });
  }
  async function save() {
    if (!operation || !detail) return;
    try {
      const values = await form.validateFields(); setBusy(true); setActionError('');
      if (operation.kind === 'payment') await post(`/case-finance/${detail.id}/payments`, { ...values, amount: String(values.amount), idempotencyKey: operation.key });
      else if (operation.kind === 'cancel') await post(`/payments/${operation.receipt!.id}/cancel`, { reason: values.reason.trim(), version: operation.receipt!.version });
      else if (operation.kind === 'confirm') await post(`/payments/${operation.receipt!.id}/confirm`, {});
      else {
        if (!files.length) { setActionError('请上传发票文件'); return; }
        if (files.reduce((size, file) => size + file.size, 0) > 10 * 1024 * 1024) { setActionError('发票文件合计不能超过 10 MB'); return; }
        const attachments = await Promise.all(files.map(file => new Promise<{ fileName: string; fileType: string; category: string; base64: string }>((resolve, reject) => {
          const reader = new FileReader(); reader.onerror = () => reject(new Error('文件读取失败')); reader.onload = () => resolve({ fileName: file.name, fileType: file.type || 'application/octet-stream', category: '收款凭证', base64: String(reader.result).split(',')[1] }); reader.readAsDataURL(file);
        })));
        await post(`/case-finance-payments/${operation.receipt!.id}/invoice`, { version: operation.receipt!.version, invoiceNo: values.invoiceNo, attachments });
      }
      setOperation(undefined); setDetail(undefined); refresh(n => n + 1);
    } catch (e) { if (!(e && typeof e === 'object' && 'errorFields' in e)) setActionError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  async function download(receipt: Receipt, file: { id: string; name: string }) {
    try {
      const response = await authenticatedFetch(`/api/v1/case-finance-payments/${receipt.id}/files/${encodeURIComponent(file.id)}`);
      if (!response.ok) throw new Error(response.status === 403 || response.status === 404 ? '发票不存在或已无权下载' : '发票下载失败，请重试');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = file.name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setDetailError(errorMessage(e)); }
  }
  return <main className="unified-area-page">
    <Space wrap><h1>案件财务待办</h1><Link to="/payments">返回收款管理</Link><Button onClick={() => refresh(n => n + 1)}>刷新</Button></Space>
    <p>案件登记审批通过后进入此列表；财务核实到账后登记收款和发票。</p>
    <Input.Search aria-label="搜索案件财务待办" placeholder="案件编号、合同编号或客户姓名" defaultValue={search} allowClear onSearch={v => { setSearch(v.trim()); setPage(1); }} style={{ maxWidth: 420, marginBottom: 16 }} />
    {error && <Alert type="error" title={error} />}
    <Table rowKey="id" dataSource={rows} scroll={{ x: 750 }} pagination={{ current: page, pageSize: 20, total, showSizeChanger: false, onChange: setPage }} columns={[
      { title: '案件编号', dataIndex: 'caseNo' }, { title: '客户', dataIndex: 'customerName' }, { title: '合同编号', render: (_, r) => r.contractNo || '无需合同' }, { title: '约定金额（元）', dataIndex: 'amount' }, { title: '操作', render: (_, r) => <Button onClick={() => { setDetail(undefined); setDetailError(''); setSelected(r.id); }}>办理收款与发票</Button> },
    ]} />
    <Modal title="案件财务信息" open={!!selected} width={850} onCancel={() => !busy && setSelected(undefined)} footer={<Button onClick={() => setSelected(undefined)}>关闭</Button>}>
      {detailError && <Alert type="error" title={detailError} />}
      {detail && <>
        <Descriptions column={2} items={[
          { key: 'case', label: '案件编号', children: detail.caseNo }, { key: 'contract', label: '合同编号', children: detail.contractNo || '无需合同' },
          { key: 'customer', label: '客户 / 付款人', children: detail.snapshot.payerName }, { key: 'amount', label: '约定金额（元）', children: detail.amount },
          { key: 'phone', label: '联系电话', children: detail.snapshot.customerPhone || '—' }, { key: 'lawyer', label: '主办律师', children: detail.snapshot.lawyerName || '—' },
          { key: 'method', label: '收费方式', children: detail.snapshot.paymentMethod || '—' }, { key: 'terms', label: '付款约定', children: detail.snapshot.paymentTerms || '—' },
        ]} />
        {detail.contractId ? <Space wrap>
          {can('payment.create') && <Link to={`/payments/new?contract=${detail.contractId}`}>登记合同收款</Link>}
          {can('invoice.create') && <Link to={`/invoices/new?contract=${detail.contractId}`}>申请合同开票</Link>}
          <Link to={`/payments?contract=${detail.contractId}`}>查看合同收款记录</Link>
        </Space> : <>
          {can('payment.create') && <Button type="primary" onClick={() => start('payment')}>登记收款</Button>}
          <Table rowKey="id" dataSource={detail.receipts} scroll={{ x: 720 }} pagination={{ pageSize: 5 }} columns={[
            { title: '收款编号', dataIndex: 'paymentNo' }, { title: '金额（元）', dataIndex: 'amount' }, { title: '付款人', dataIndex: 'payerName' }, { title: '状态', render: (_, r) => <Tag>{status[r.status] || r.status}</Tag> },
            { title: '发票', render: (_, r) => <>{r.invoiceNo || '未登记'}{r.invoiceFiles.map(f => <Button key={f.id} type="link" onClick={() => void download(r, f)}>{f.name}</Button>)}</> },
            { title: '操作', render: (_, r) => <Space wrap>{r.status === 'PENDING' && can('payment.confirm') && <Button onClick={() => start('confirm', r)}>确认到账</Button>}{r.status === 'PENDING' && can('payment.confirm') && <Button danger onClick={() => start('cancel', r)}>取消待确认收款</Button>}<Link to={`/payments/${r.id}`}>收款详情</Link>{r.status === 'CONFIRMED' && r.invoiceStatus === 'NOT_ISSUED' && can('invoice.complete') && <Button onClick={() => start('invoice', r)}>登记发票并上传</Button>}</Space> },
          ]} />
        </>}
      </>}
    </Modal>
    <Modal title={operation?.kind === 'payment' ? '登记案件收款' : operation?.kind === 'invoice' ? '登记已开具发票' : operation?.kind === 'cancel' ? '取消待确认收款' : '确认到账'} open={!!operation} onCancel={() => !busy && setOperation(undefined)} onOk={() => void save()} confirmLoading={busy}>
      {actionError && <Alert type="error" title={actionError} />}
      <Form form={form} layout="vertical">
        {operation?.kind === 'payment' && <>
          <Form.Item name="amount" label="收款金额（元）" rules={[{ required: true }]}><InputNumber min={0.01} precision={2} stringMode /></Form.Item>
          <Form.Item name="payerName" label="付款人" rules={[{ required: true }]}><Input maxLength={100} /></Form.Item>
          <Form.Item name="paidAt" label="到账日期" rules={[{ required: true }]}><Input type="date" /></Form.Item>
          <Form.Item name="method" label="收款方式"><Input maxLength={100} /></Form.Item><Form.Item name="account" label="收款账户"><Input maxLength={100} /></Form.Item><Form.Item name="remark" label="备注"><Input.TextArea maxLength={500} /></Form.Item>
        </>}
        {operation?.kind === 'cancel' && <><p>保留单据和原金额，不发生退款。</p><Form.Item name="reason" label="取消原因" rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} /></Form.Item></>}
        {operation?.kind === 'confirm' && <p>确认已核实 {operation.receipt?.amount} 元到账？</p>}
        {operation?.kind === 'invoice' && <><Form.Item name="invoiceNo" label="发票号码" rules={[{ required: true }]}><Input maxLength={100} /></Form.Item><Upload multiple accept=".pdf,.png,.jpg,.jpeg" beforeUpload={file => { setFiles(old => [...old, file]); return false; }} fileList={files.map((f, i) => ({ uid: String(i), name: f.name }))} onRemove={file => setFiles(old => old.filter((_, i) => String(i) !== file.uid))}><Button>上传发票（合计不超过 10 MB）</Button></Upload></>}
      </Form>
    </Modal>
  </main>;
}
