import FilePreviewButton from '@/features/files/FilePreviewButton';
import { useEffect, useState } from 'react';
import { Alert, Button, Descriptions, Form, Input, InputNumber, Space, Tabs, Tag, Upload } from 'antd';
import Table from '@/components/ResizableTable';
import { Link, useSearchParams } from 'react-router';
import Modal from '@/components/DraggableModal';
import { get, post, authenticatedFetch } from '@/features/workspaces/api';
import { requestErrorMessage as errorMessage } from '@/api/errors';
import { useAuthStore } from '@/stores/authStore';

type Progress = {
  collectionTarget: string; confirmed: string; invoiceTarget: string; issued: string;
  pendingReceipt: boolean; needsCollection: boolean; pendingInvoice: boolean; needsInvoice: boolean;
  missingInvoiceFiles: boolean; completed: boolean; collectionReason: string | null; invoiceReason: string | null;
};
type Task = { id: string; caseNo: string; customerName: string; amount: string; contractNo: string | null; createdAt: string; progress?: Progress };
type Receipt = { id: string; paymentNo: string; amount: string; payerName: string; status: string; version: number; invoiceStatus: string; invoiceNo: string | null; invoiceFiles: { id: string; name: string }[] };
type Detail = { id: string; caseNo: string; amount: string; contractId: string | null; contractNo: string | null; contractStatus: string | null; snapshot: Record<string, string>; receipts: Receipt[]; progress?: Progress };
type Requirement = { kind: 'requirement'; item: 'collection' | 'invoice'; required: boolean };
type FinanceOperation = { kind: 'payment' | 'invoice' | 'confirm' | 'cancel'; receipt?: Receipt; key: string };
const status: Record<string, string> = { PENDING: '待核实到账', CONFIRMED: '已确认到账', VOIDED: '已冲销', CANCELLED: '已取消', REFUNDED: '已退款' };

function ProgressTags({ progress }: { progress?: Progress }) {
  if (!progress) return null;
  if (progress.completed) return <Tag color="success">已办结</Tag>;
  return <Space wrap>
    {progress.pendingReceipt && <Tag color="processing">待确认到账</Tag>}
    {progress.needsCollection && <Tag color="warning">{Number(progress.collectionTarget) > 0 ? '待收款' : '待确认是否收款'}</Tag>}
    {progress.pendingInvoice && <Tag color="processing">开票申请办理中</Tag>}
    {progress.needsInvoice && !progress.pendingInvoice && <Tag color="warning">待开票</Tag>}
    {progress.missingInvoiceFiles && <Tag color="warning">待补发票附件</Tag>}
  </Space>;
}

function requirementTitle(operation: Requirement) {
  return (operation.required ? '恢复' : '确认无需') + (operation.item === 'collection' ? '收款' : '开票') +
    (operation.required ? '办理' : '');
}

export default function CaseFinanceTasks() {
  const [params] = useSearchParams();
  const [page, setPage] = useState(1), [search, setSearch] = useState(params.get('caseNo') || '');
  const [rows, setRows] = useState<Task[]>([]), [total, setTotal] = useState(0);
  const [view, setView] = useState<'pending' | 'completed'>('pending');
  const [detail, setDetail] = useState<Detail>(), [selected, setSelected] = useState<string | undefined>(params.get('task') || undefined);
  const [error, setError] = useState(''), [detailError, setDetailError] = useState(''), [busy, setBusy] = useState(false), [revision, refresh] = useState(0);
  const [operation, setOperation] = useState<FinanceOperation | Requirement>();
  const [actionError, setActionError] = useState(''), [files, setFiles] = useState<File[]>([]);
  const [form] = Form.useForm();
  const can = useAuthStore(s => s.hasPermission);
  const userId = useAuthStore(s => s.authorization?.userId);
  useEffect(() => {
    let active = true;
    void get<{ items: Task[]; total: number }>(`/case-finance?page=${page}&keyword=${encodeURIComponent(search)}&view=${view}`)
      .then(r => {
        if (!active) return;
        setRows(r.items); setTotal(r.total); setError('');
        const last = Math.max(1, Math.ceil(r.total / 20));
        if (page > last) setPage(last);
      }).catch(e => { if (active) { setError(errorMessage(e)); setRows([]); setTotal(0); } });
    return () => { active = false; };
  }, [page, search, revision, view]);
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
  function start(kind: FinanceOperation['kind'], receipt?: Receipt) {
    form.resetFields(); form.setFieldsValue({ payerName: detail?.snapshot.payerName, paidAt: new Date().toISOString().slice(0, 10), invoiceNo: receipt?.invoiceNo });
    setFiles([]); setActionError(''); setOperation({ kind, receipt, key: crypto.randomUUID() });
  }
  function changeRequirement(item: Requirement['item'], required: boolean) {
    form.resetFields();
    setActionError('');
    setOperation({ kind: 'requirement', item, required });
  }
  async function save() {
    if (!operation || !detail) return;
    try {
      const values = await form.validateFields(); setBusy(true); setActionError('');
      if (operation.kind === 'payment') await post(`/case-finance/${detail.id}/payments`, { ...values, amount: String(values.amount), idempotencyKey: operation.key });
      else if (operation.kind === 'cancel') await post(`/payments/${operation.receipt!.id}/cancel`, { reason: values.reason.trim(), version: operation.receipt!.version });
      else if (operation.kind === 'confirm') await post(`/payments/${operation.receipt!.id}/confirm`, {});
      else if (operation.kind === 'requirement') await post(`/case-finance/${detail.id}/requirement`, { item: operation.item, required: operation.required, reason: values.reason.trim() });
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
    <Tabs activeKey={view} onChange={key => {
      setRows([]); setTotal(0); setPage(1); setView(key === 'completed' ? 'completed' : 'pending');
    }} items={[{ key: 'pending', label: '待办理' }, { key: 'completed', label: '已办结' }]} />
    <Input.Search aria-label="搜索案件财务待办" placeholder="案件编号、合同编号或客户姓名" defaultValue={search} allowClear onSearch={v => { setSearch(v.trim()); setPage(1); }} style={{ maxWidth: 420, marginBottom: 16 }} />
    {error && <Alert type="error" title={error} />}
    <Table columnWidthsKey={`case-finance:${userId ?? 'anonymous'}:tasks`} rowKey="id" dataSource={rows} pagination={{ current: page, pageSize: 20, total, showSizeChanger: false, onChange: setPage }} columns={[
      { title: '案件编号', dataIndex: 'caseNo', width: 180 }, { title: '客户', dataIndex: 'customerName', width: 130 },
      { title: '合同编号', key: 'contract', width: 200, render: (_, r) => r.contractNo || '无需合同' },
      { title: '约定金额（元）', dataIndex: 'amount', width: 136, align: 'right' },
      { title: '财务进度', key: 'progress', width: 218, render: (_, r) => <ProgressTags progress={r.progress} /> },
      { title: '操作', key: 'actions', width: 155, render: (_, r) => <Button onClick={() => { setDetail(undefined); setDetailError(''); setSelected(r.id); }}>
        {r.progress?.completed ? '查看财务记录' : '办理收款与发票'}
      </Button> },
    ]} />
    <Modal title="案件财务信息" open={!!selected} width={850} onCancel={() => !busy && setSelected(undefined)} footer={<Button onClick={() => setSelected(undefined)}>关闭</Button>}>
      {detailError && <Alert type="error" title={detailError} />}
      {detail && <>
        <Descriptions column={2} items={[
          { key: 'case', label: '案件编号', children: detail.caseNo }, { key: 'contract', label: '合同编号', children: detail.contractNo || '无需合同' },
          { key: 'customer', label: '客户 / 付款人', children: detail.snapshot.payerName }, { key: 'amount', label: '约定金额（元）', children: detail.amount },
          { key: 'phone', label: '联系电话', children: detail.snapshot.customerPhone || '—' }, { key: 'lawyer', label: '主办律师', children: detail.snapshot.lawyerName || '—' },
          { key: 'method', label: '收费方式', children: detail.snapshot.paymentMethod || '—' }, { key: 'terms', label: '付款约定', children: detail.snapshot.paymentTerms || '—' },
          ...(detail.progress ? [
            { key: 'progress', label: '财务进度', span: 2, children: <ProgressTags progress={detail.progress} /> },
            { key: 'receipts', label: '累计确认到账', children: detail.progress.confirmed + ' 元' },
            { key: 'invoices', label: '累计已开票', children: detail.progress.issued + ' 元' },
            ...(detail.progress.collectionReason ? [{ key: 'collectionReason', label: '无需收款说明', children: detail.progress.collectionReason }] : []),
            ...(detail.progress.invoiceReason ? [{ key: 'invoiceReason', label: '无需开票说明', children: detail.progress.invoiceReason }] : []),
          ] : []),
        ]} />
        {detail.progress && <Space wrap style={{ marginBottom: 12 }}>
          {can('payment.confirm') && detail.progress.needsCollection && !detail.progress.pendingReceipt &&
            Number(detail.progress.collectionTarget) === 0 && Number(detail.progress.confirmed) === 0 &&
            <Button onClick={() => changeRequirement('collection', false)}>确认无需收款</Button>}
          {can('invoice.complete') && detail.progress.needsInvoice && !detail.progress.pendingInvoice &&
            <Button onClick={() => changeRequirement('invoice', false)}>确认无需开票</Button>}
          {can('payment.confirm') && detail.progress.collectionReason &&
            <Button onClick={() => changeRequirement('collection', true)}>恢复收款办理</Button>}
          {can('invoice.complete') && detail.progress.invoiceReason &&
            <Button onClick={() => changeRequirement('invoice', true)}>恢复开票办理</Button>}
        </Space>}
        {detail.contractId ? <Space wrap>
          {can('payment.create') && <Link to={`/payments/new?contract=${detail.contractId}`}>登记合同收款</Link>}
          {can('invoice.create') && <Link to={`/invoices/new?contract=${detail.contractId}`}>申请合同开票</Link>}
          <Link to={`/payments?contract=${detail.contractId}`}>查看合同收款记录</Link>
          {can('invoice.read') && <Link to={`/invoices?contract=${detail.contractId}`}>
            {detail.progress?.missingInvoiceFiles ? '查看发票并补传附件' : '查看合同发票'}
          </Link>}
          {can('refund.read') && <Link to={`/refunds?contract=${detail.contractId}`}>查看退款减免记录</Link>}
        </Space> : <>
          {can('payment.create') && <Button type="primary" onClick={() => start('payment')}>登记收款</Button>}
          <Table columnWidthsKey={`case-finance:${userId ?? 'anonymous'}:receipts`} rowKey="id" dataSource={detail.receipts} pagination={{ pageSize: 5 }} columns={[
            { title: '收款编号', dataIndex: 'paymentNo', width: 155 }, { title: '金额（元）', dataIndex: 'amount', width: 116 },
            { title: '付款人', dataIndex: 'payerName', width: 120 }, { title: '状态', key: 'status', width: 132, render: (_, r) => <Tag>{status[r.status] || r.status}</Tag> },
            { title: '发票', key: 'invoice', width: 180, render: (_, r) => <>{r.invoiceNo || '未登记'}{r.invoiceFiles.map(f =>
              <Space key={f.id} size={0} wrap>
                <FilePreviewButton link size="small" name={f.name} url={`/api/v1/case-finance-payments/${r.id}/files/${encodeURIComponent(f.id)}`}>{f.name}</FilePreviewButton>
                <Button size="small" type="link" onClick={() => void download(r, f)}>下载</Button>
              </Space>)}</> },
            { title: '操作', key: 'actions', width: 242, render: (_, r) => <Space wrap>
              {r.status === 'PENDING' && can('payment.confirm') && <>
                <Button onClick={() => start('confirm', r)}>确认到账</Button>
                <Button danger onClick={() => start('cancel', r)}>取消待确认收款</Button>
              </>}
              <Link to={`/payments/${r.id}`}>收款详情</Link>
              {r.status === 'CONFIRMED' && r.invoiceStatus === 'NOT_ISSUED' && can('invoice.complete') &&
                <Button onClick={() => start('invoice', r)}>登记发票并上传</Button>}
              {['CONFIRMED', 'REFUNDED'].includes(r.status) && r.invoiceStatus === 'ISSUED' &&
                (!r.invoiceFiles.length || !r.invoiceNo?.trim()) && can('invoice.complete') &&
                <Button onClick={() => start('invoice', r)}>补全发票资料</Button>}
            </Space> },
          ]} />
        </>}
      </>}
    </Modal>
    <Modal title={operation?.kind === 'requirement' ? requirementTitle(operation) : operation?.kind === 'payment' ? '登记案件收款' :
      operation?.kind === 'invoice' ? (operation.receipt?.invoiceStatus === 'ISSUED' ? '补全发票资料' : '登记已开具发票') :
      operation?.kind === 'cancel' ? '取消待确认收款' : '确认到账'} open={!!operation}
      onCancel={() => !busy && setOperation(undefined)} onOk={() => void save()} confirmLoading={busy}>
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
        {operation?.kind === 'requirement' && <Form.Item name="reason" label="办理说明" rules={[{ required: true, whitespace: true }]}>
          <Input.TextArea maxLength={300} />
        </Form.Item>}
        {operation?.kind === 'invoice' && <><Form.Item name="invoiceNo" label="发票号码" rules={[{ required: true }]}>
          <Input maxLength={100} readOnly={operation.receipt?.invoiceStatus === 'ISSUED' && !!operation.receipt.invoiceNo?.trim()} />
        </Form.Item><Upload multiple accept=".pdf,.png,.jpg,.jpeg" beforeUpload={file => { setFiles(old => [...old, file]); return false; }} fileList={files.map((f, i) => ({ uid: String(i), name: f.name }))} onRemove={file => setFiles(old => old.filter((_, i) => String(i) !== file.uid))}><Button>上传发票（合计不超过 10 MB）</Button></Upload></>}
      </Form>
    </Modal>
  </main>;
}
