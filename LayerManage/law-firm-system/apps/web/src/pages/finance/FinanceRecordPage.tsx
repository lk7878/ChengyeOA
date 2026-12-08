import { formatMoney, formatBusinessDate, invoiceStatusLabels, refundStatusLabels } from '@/utils/business-format';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Form,
  Input,
  InputNumber,
  DatePicker,
  Space,
  Spin,
  Tag,
  Upload,
  type UploadFile,
  message,
} from 'antd';
import Modal from '@/components/DraggableModal';
import { Link, useParams, useSearchParams } from 'react-router';
import dayjs from 'dayjs';
import { paymentApi, type PaymentView } from '@/api/payment';
import { invoiceApi, type InvoiceView } from '@/api/invoice';
import { refundApi, type RefundView } from '@/api/refund';
import { costApi, type CostView } from '@/api/cost';
import { useAuthStore } from '@/stores/authStore';
import { requestErrorMessage as errorMessage } from '@/api/errors';
import { BusinessTableLinks } from '@/features/crm/BusinessWorkspacePage';
import type { PermissionCode } from '@/features/authorization/types';
import FinanceCreatePage from './FinanceCreatePage';
import InvoiceReviewerField from './InvoiceReviewerField';
import InvoiceReviewMaterials from './InvoiceReviewMaterials';
import InvoiceFileLinks from './InvoiceFileLinks';

export type FinanceKind = 'payment' | 'invoice' | 'refund' | 'cost';
type RecordView = PaymentView | InvoiceView | RefundView | CostView;
const meta = {
  payment: { title: '收款', path: '/payments', source: 'PAYMENTS' },
  invoice: { title: '发票', path: '/invoices', source: 'INVOICES' },
  refund: { title: '退款减免', path: '/refunds', source: 'REFUNDS' },
  cost: { title: '成本', path: '/costs', source: 'COSTS' },
} as const;
const statusNames: Record<string, string> = {
  PENDING: '待处理',
  CONFIRMED: '已确认',
  VOIDED: '已冲销', CANCELLED: '已取消',
  REFUNDED: '已退款',
  APPROVED: '已批准',
  REJECTED: '已驳回',
  COMPLETED: '已完成',
  EXECUTED: '已执行',
};
const categories: Record<string, string> = {
  CHANNEL: '渠道成本',
  EVIDENCE: '取证成本',
  CASE_HANDLING: '办案成本',
  LABOR: '人工成本',
  OFFICE: '办公成本',
  REIMBURSEMENT: '报销成本',
};
type ActionName = 'assignReviewer' | 'cancel' | 'confirm' | 'void' | 'approve' | 'reject' | 'complete' | 'addIssuedFiles' | 'execute' | 'edit' | 'delete';
const actionNames: Record<ActionName, string> = {
  assignReviewer: '指定开票审核人',
  cancel: '取消待确认收款',
  confirm: '确认收款',
  void: '冲销收款',
  approve: '审批通过',
  reject: '驳回申请',
  complete: '完成开票',
  addIssuedFiles: '补传发票附件',
  execute: '执行退款减免',
  edit: '编辑成本',
  delete: '删除成本',
};

const invoiceFileSizeLimit = 10 * 1024 * 1024;
const invoiceFileCountLimit = 20;

function encodeInvoiceAttachment(file: UploadFile) {
  return new Promise<{ fileName: string; base64: string }>((resolve, reject) => {
    if (!file.originFileObj) {
      reject(new Error('无法读取发票附件，请重新选择文件。'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取发票附件，请重新选择文件。'));
    reader.onload = () => resolve({ fileName: file.name, base64: String(reader.result).split(',')[1] });
    reader.readAsDataURL(file.originFileObj);
  });
}

export default function FinanceRecordPage({ kind }: { kind: FinanceKind }) {
  const { id } = useParams();
  return id ? (
    <FinanceDetail key={kind + ':' + id} id={id} kind={kind} />
  ) : (
    <FinanceCreatePage key={kind} kind={kind} />
  );
}
function FinanceDetail({ id, kind }: { id: string; kind: FinanceKind }) {
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const [params] = useSearchParams();
  const [record, setRecord] = useState<RecordView>();
  const [error, setError] = useState('');
  const [removed, setRemoved] = useState(false);
  const [action, setAction] = useState<{ name: ActionName; record: RecordView }>();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [form] = Form.useForm();
  const alive = useRef(true);
  const sequence = useRef(0);
  const returnParams = new URLSearchParams(params);
  if (returnParams.has('base')) returnParams.set('record', id);
  else returnParams.delete('record');
  const back = meta[kind].path + (returnParams.size ? '?' + returnParams.toString() : '');
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const result =
        kind === 'payment'
          ? await paymentApi.detail(id)
          : kind === 'invoice'
            ? await invoiceApi.detail(id)
            : kind === 'refund'
              ? await refundApi.detail(id)
              : await costApi.detail(id);
      if (!alive.current || request !== sequence.current) return;
      setRecord((previous) => (previous && previous.version > result.data.version ? previous : result.data));
      setError('');
    } catch (e) {
      if (!alive.current || request !== sequence.current) return;
      setError(errorMessage(e));
      const status = (e as { response?: { status?: number } }).response?.status;
      if (status && [401, 403, 404].includes(status)) {
        setRecord(undefined);
        setAction(undefined);
        form.resetFields();
      }
    }
  }, [id, kind, form]);
  useEffect(() => {
    alive.current = true;
    if (removed)
      return () => {
        alive.current = false;
        sequence.current++;
      };
    // Load the authorized route record; refresh sets state only after the request settles.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const timer = window.setInterval(() => {
      if (!removed) void refresh();
    }, 5000);
    const focus = () => {
      if (!removed) void refresh();
    };
    window.addEventListener('focus', focus);
    return () => {
      alive.current = false;
      // Invalidate all outstanding reads, including those started after this effect.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      sequence.current++;
      window.clearInterval(timer);
      window.removeEventListener('focus', focus);
    };
  }, [refresh, removed]);
  const permission = (name: ActionName) =>
    (kind + '.' + (name === 'cancel' ? 'confirm' : name === 'reject' ? 'approve' : name === 'edit' ? 'update' : name)) as PermissionCode;
  const invoice = kind === 'invoice' ? record as InvoiceView | undefined : undefined;
  const useReviewMaterials = Boolean(invoice?.canReview || invoice?.reviewMaterials);
  const canAct = (name: ActionName) => {
    if (invoice) {
      if (name === 'assignReviewer') return invoice.canAssignReviewer === true;
      if (name === 'approve' || name === 'reject') return invoice.canReview === true;
      if (name === 'complete') return invoice.canComplete === true;
      if (name === 'addIssuedFiles') return invoice.canAddIssuedFiles === true;
    }
    return hasPermission(permission(name));
  };
  const invoiceStatus = invoice?.status === 'PENDING' && !invoice.reviewerId
    ? '待指定审核人'
    : invoice && invoiceStatusLabels[invoice.status];
  const actionLabel = (name: ActionName) =>
    name === 'assignReviewer' && invoice?.reviewerId ? '更换开票审核人' : actionNames[name];
  const available: ActionName[] = !record
    ? []
    : kind === 'cost'
      ? (record as CostView).sourceWorkflowId ? [] : ['edit', 'delete']
      : record && 'status' in record
        ? kind === 'payment'
          ? record.status === 'PENDING'
            ? ['confirm', 'cancel']
            : record.status === 'CONFIRMED'
              ? ['void']
              : []
          : record.status === 'PENDING'
            ? kind === 'invoice' ? ['assignReviewer', 'approve', 'reject'] : ['approve', 'reject']
            : record.status === 'APPROVED'
              ? [kind === 'invoice' ? 'complete' : 'execute']
              : invoice?.status === 'COMPLETED' ? ['addIssuedFiles'] : []
        : [];
  const open = (name: ActionName) => {
    if (!record) return;
    form.resetFields();
    if (name === 'edit' && 'occurredAt' in record)
      form.setFieldsValue({ amount: record.amount, occurredAt: dayjs(record.occurredAt), note: record.note });
    setActionError('');
    setAction({ name, record });
  };
  const submit = async () => {
    if (!action || busy || !canAct(action.name)) return;
    let values;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    setBusy(true);
    setActionError('');
    try {
      const current = action.record;
      let result: { data: RecordView } | undefined;
      if (kind === 'payment') {
        result =
          action.name === 'confirm'
            ? await paymentApi.confirm(id)
            : action.name === 'cancel' ? await paymentApi.cancel(id, { reason: values.reason.trim(), version: current.version }) : await paymentApi.void(id, { reason: values.reason.trim() });
      } else if (kind === 'invoice') {
        if (action.name === 'assignReviewer') {
          result = await invoiceApi.assignReviewer(id, { reviewerId: values.reviewerId, version: current.version });
        } else if (action.name === 'approve') {
          result = await invoiceApi.approve(id, { comment: values.comment?.trim() });
        } else if (action.name === 'reject') {
          result = await invoiceApi.reject(id, { comment: values.comment.trim() });
        } else {
          const attachments = await Promise.all((values.attachments as UploadFile[]).map(encodeInvoiceAttachment));
          result = action.name === 'addIssuedFiles'
            ? await invoiceApi.addIssuedFiles(id, { version: current.version, attachments })
            : await invoiceApi.complete(id, { invoiceNo: values.invoiceNo.trim(), attachments });
        }
      } else if (kind === 'refund') {
        if (action.name === 'approve')
          result = await refundApi.approve(id, {
            comment: values.comment?.trim(), expectedVersion: current.version,
          });
        else
          result =
            action.name === 'reject'
              ? await refundApi.reject(id, { comment: values.comment.trim() })
              : await refundApi.execute(id, { comment: values.comment?.trim() });
      } else if (action.name === 'edit') {
        result = await costApi.update(id, {
          amount: values.amount,
          occurredAt: values.occurredAt.toISOString(),
          note: values.note?.trim() || '',
          version: current.version,
        });
      } else {
        await costApi.remove(id);
        if (alive.current) {
          setRemoved(true);
          setRecord(undefined);
        }
      }
      if (!alive.current) return;
      if (result)
        setRecord((previous) =>
          previous && previous.version > result.data.version ? previous : result.data,
        );
      setAction(undefined);
      form.resetFields();
      if (invoice) void refresh();
      message.success(action.name === 'assignReviewer' ? '已提交开票审核' : '操作已完成');
    } catch (e) {
      if (alive.current && (e as Error).message !== 'STEP_UP_CANCELLED') setActionError(errorMessage(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  return (
    <div className="unified-area-page">
      <Space wrap>
        {kind === 'invoice' && !hasPermission('invoice.read')
          ? <Link to="/notifications">返回通知中心</Link>
          : <Link to={back}>返回{meta[kind].title}工作表</Link>}
        {record && (kind !== 'invoice' || hasPermission('invoice.read')) && <BusinessTableLinks source={meta[kind].source} recordId={id} />}
      </Space>
      <h1>{meta[kind].title}详情</h1>
      {kind==='cost'&&(record as CostView | undefined)?.sourceWorkflowId&&<Alert type="info" title="此成本由报销审批生成，付款与发票状态请在原报销单办理。" action={hasPermission('approval.read')?<Link to={'/office-operations?kind=REIMBURSEMENT&workflow='+(record as CostView).sourceWorkflowId}>查看原报销及付款记录</Link>:undefined}/> }
      {error && (
        <Alert type="error" title={error} action={<Button onClick={() => void refresh()}>重试</Button>} />
      )}
      {removed ? (
        <Alert type="success" title="成本已删除" />
      ) : !record && !error ? (
        <Spin aria-label="正在读取单据" />
      ) : (
        record && (
          <>
            <Space wrap style={{ marginBottom: 16 }}>
              {'status' in record && <Tag>{(kind === 'refund' ? refundStatusLabels[record.status] : kind === 'payment' && record.status === 'PENDING' ? '待确认到账' : invoiceStatus || statusNames[record.status]) || record.status}</Tag>}
              {available
                .filter(canAct)
                .map((name) => (
                  <Button
                    key={name}
                    danger={['cancel', 'void', 'delete', 'reject'].includes(name)}
                    onClick={() => open(name)}
                  >
                    {actionLabel(name)}
                  </Button>
                ))}
              <Button onClick={() => void refresh()}>刷新</Button>
            </Space>
            <Card>
              {kind === 'refund' && 'sourceRecordId' in record && record.sourceRecordId && record.status !== 'EXECUTED' && <Alert type="info" title="此申请来自案管退费管理表" description="审批通过后，请通过上方“在工作表中打开”填写实际退费金额、退费时间并上传退费凭证，再执行退款。完成后将自动同步到案管表。" style={{marginBottom:16}} />}
              <Descriptions
                bordered
                column={{ xs: 1, sm: 2, lg: 3 }}
                items={[
                  {
                    key: 'no',
                    label: '单据编号',
                    children:
                      'paymentNo' in record
                        ? record.paymentNo
                        : 'requestNo' in record
                          ? record.requestNo
                          : record.id,
                  },
                  { key: 'amount', label: invoice ? '申请开票金额（元）' : '金额（元）', children: formatMoney(record.amount) },
                  ...('sourceRecordId' in record && record.sourceRecordId ? [
                    {key:'actualAmount',label:'实际退费金额',children:formatMoney(record.actualAmount)},
                    {key:'refundPaidAt',label:'退费时间',children:record.paidAt?formatBusinessDate(record.paidAt):'—'},
                    {key:'recipientName',label:'收款人',children:record.recipientName||'—'},
                    {key:'recipientBank',label:'开户行',children:record.recipientBank||'—'},
                    {key:'recipientAccount',label:'银行卡账号',children:record.recipientAccount||'—'},
                  ]:[]),
                  ...('category' in record
                    ? [
                        {
                          key: 'category',
                          label: '成本分类',
                          children: categories[record.category] || record.category,
                        },
                      ]
                    : []),
                  ...('type' in record
                    ? [
                        {
                          key: 'type',
                          label: '申请类型',
                          children: record.type === 'REFUND' ? '退款' : '减免',
                        },
                      ]
                    : []),
                  ...('contractId' in record && !invoice?.reviewMaterials
                    ? [
                        {
                          key: 'contract',
                          label: '关联合同',
                          children: !record.contractId ? '无需合同' : !useReviewMaterials && hasPermission('contract.read') ? (
                            <Link to={'/contracts/' + record.contractId}>{invoice?.contractNo || '打开关联合同'}</Link>
                          ) : (
                            invoice?.contractNo || '按单据权限查看'
                          ),
                        },
                      ]
                    : []),
                  ...('financeTaskId' in record && record.financeTaskId ? [{ key: 'financeTask', label: '案件财务待办', children: <Link to="/payments?caseFinance=1">查看案件财务待办</Link> }] : []),
                  ...('linkedCase' in record && record.linkedCase && !useReviewMaterials
                    ? [
                        {
                          key: 'case',
                          label: '关联案件',
                          children: (
                            <Link to={'/cases/' + record.linkedCase.id}>
                              {record.linkedCase.caseNo} · {record.linkedCase.title}
                            </Link>
                          ),
                        },
                      ]
                    : []),
                  ...('caseId' in record && record.caseId && !useReviewMaterials && hasPermission('case.read')
                    ? [
                        {
                          key: 'case',
                          label: '关联案件',
                          children: <Link to={'/cases/' + record.caseId}>{invoice?.caseNo || '打开关联案件'}</Link>,
                        },
                      ]
                    : []),
                  ...(invoice?.caseNo && !invoice.reviewMaterials && (useReviewMaterials || !invoice.caseId || !hasPermission('case.read'))
                    ? [{ key: 'caseNo', label: '案件编号', children: invoice.caseNo }]
                    : []),
                  ...('method' in record
                    ? [
                        { key: 'method', label: '收款方式', children: record.method || '—' },
                        { key: 'account', label: '收款账户', children: record.account || '—' },
                        {
                          key: 'paidAt',
                          label: '收款时间',
                          children: record.paidAt ? formatBusinessDate(record.paidAt) : '—',
                        },
                      ]
                    : []),
                  ...(invoice
                    ? [{ key: 'reviewer', label: '开票审核人', children: invoice.reviewerLabel || '—' },
                       { key: 'invoiceNo', label: '发票号码', children: invoice.invoiceNo || '—' }]
                    : []),
                  ...('occurredAt' in record
                    ? [
                        {
                          key: 'occurredAt',
                          label: '发生时间',
                          children: formatBusinessDate(record.occurredAt),
                        },
                      ]
                    : []),
                  ...('reason' in record
                    ? [{ key: 'reason', label: '申请说明', children: record.reason || '—' }]
                    : []),
                  ...('note' in record ? [{ key: 'note', label: '备注', children: record.note || '—' }] : []),
                  ...('remark' in record
                    ? [{ key: 'remark', label: '备注', children: record.remark || '—' }]
                    : []),
                  ...(invoice?.issuedFiles ? [{
                    key: 'issuedFiles',
                    label: '发票附件',
                    span: 3,
                    children: invoice.issuedFiles.length ? (
                      <Space vertical size={4}>
                        {invoice.issuedFiles.map(file => (
                          <InvoiceFileLinks key={file.id} invoiceId={invoice.id} file={file} source="issued-files" />
                        ))}
                      </Space>
                    ) : '未上传',
                  }] : []),
                  ...('approvalComment' in record
                    ? [{ key: 'approval', label: '审批意见', children: record.approvalComment || '—' }]
                    : []),
                  ...('cancelledAt' in record && record.cancelledAt ? [
                    { key: 'cancelledAt', label: '取消时间', children: formatBusinessDate(record.cancelledAt) },
                    { key: 'cancelledBy', label: '取消人', children: record.cancelledByName || '已记录（刷新查看）' },
                    { key: 'cancelReason', label: '取消原因', children: record.cancelReason },
                  ] : []),
                  ...('voidReason' in record
                    ? [{ key: 'voidReason', label: '冲销原因', children: record.voidReason || '—' }]
                    : []),
                  ...('sourceApprovalId' in record &&
                  record.sourceApprovalId &&
                  hasPermission('approval.read')
                    ? [
                        {
                          key: 'sourceApproval',
                          label: '来源审批',
                          children: (
                            <Link
                              to={
                                '/approvals?' +
                                new URLSearchParams({ instance: record.sourceApprovalId, role: 'APPLIED' })
                              }
                            >
                              打开原审批记录
                            </Link>
                          ),
                        },
                      ]
                    : []),
                  {
                    key: 'created',
                    label: '创建时间',
                    children: formatBusinessDate(record.createdAt),
                  },
                  {
                    key: 'updated',
                    label: '更新时间',
                    children: formatBusinessDate(record.updatedAt),
                  },
                ]}
              />
            </Card>
            {invoice?.reviewMaterials && <InvoiceReviewMaterials invoiceId={invoice.id} materials={invoice.reviewMaterials} />}
          </>
        )
      )}
      <Modal
        title={action ? actionLabel(action.name) : ''}
        open={!!action}
        confirmLoading={busy}
        closable={!busy}
        keyboard={!busy}
        okButtonProps={{ disabled: !!action && !canAct(action.name) }}
        okText={action?.name === 'assignReviewer' ? '提交审核' : '确认办理'}
        onOk={() => void submit()}
        onCancel={() => {
          if (!busy) setAction(undefined);
        }}
        mask={{ closable: false }}
      >
        {actionError && <Alert type="error" title={actionError} />}
        {action && ['confirm', 'void', 'execute', 'delete'].includes(action.name) && (
          <p>{kind === 'payment' && action.name === 'confirm' ? '请本人核对银行实际到账后再确认。登记收款不代表已经到账；确认后记录确认人和时间，并更新已收金额。' : '请核对金额和关联单据后确认，操作会更新正式业务记录。'}</p>
        )}
        <Form form={form} layout="vertical" disabled={busy}>
          {action?.name === 'cancel' && <p>取消后保留原单据和金额，不计入待确认或已收金额；此操作不发生退款。</p>}
          {action && ['void', 'cancel'].includes(action.name) && (
            <Form.Item name="reason" label={action?.name === 'cancel' ? '取消原因' : '冲销原因'} rules={[{ required: true, whitespace: true }]}>
              <Input.TextArea maxLength={500} />
            </Form.Item>
          )}
          {action && ['approve', 'reject', 'execute'].includes(action.name) && (
            <Form.Item
              name="comment"
              label={action.name === 'reject' ? '驳回原因' : '办理意见'}
              rules={[{ required: action.name === 'reject', whitespace: true }]}
            >
              <Input.TextArea maxLength={500} />
            </Form.Item>
          )}
          {action?.name === 'assignReviewer' && <InvoiceReviewerField />}
          {action?.name === 'complete' && (
            <Form.Item name="invoiceNo" label="发票号码" rules={[{ required: true, whitespace: true, message: '请输入发票号码' }]}>
              <Input maxLength={100} />
            </Form.Item>
          )}
          {(action?.name === 'complete' || action?.name === 'addIssuedFiles') && (
            <Form.Item
              name="attachments"
              label="发票附件"
              valuePropName="fileList"
              getValueFromEvent={event => event.fileList}
              extra="支持 PDF、PNG、JPG，最多 20 个文件，合计不超过 10 MB。"
              rules={[
                { required: true, type: 'array', message: '请上传发票附件' },
                { validator: async (_, files: UploadFile[] = []) => {
                  if (files.length > invoiceFileCountLimit) throw new Error('最多可上传 20 个发票附件');
                  if (files.some(file => !/\.(pdf|png|jpe?g)$/i.test(file.name) || !file.size)) {
                    throw new Error('请选择非空的 PDF、PNG 或 JPG 文件');
                  }
                  if (files.reduce((sum, file) => sum + (file.size ?? 0), 0) > invoiceFileSizeLimit) {
                    throw new Error('发票附件合计不能超过 10 MB');
                  }
                } },
              ]}
            >
              <Upload accept=".pdf,.png,.jpg,.jpeg" beforeUpload={() => false} multiple>
                <Button>选择发票附件</Button>
              </Upload>
            </Form.Item>
          )}
          {action?.name === 'edit' && (
            <>
              <Form.Item name="amount" label="金额（元）" rules={[{ required: true }]}>
                <InputNumber
                  stringMode
                  min="0.01"
                  max="9999999999999999.99"
                  precision={2}
                  style={{ width: '100%' }}
                />
              </Form.Item>
              <Form.Item name="occurredAt" label="发生时间" rules={[{ required: true }]}>
                <DatePicker showTime />
              </Form.Item>
              <Form.Item name="note" label="备注">
                <Input.TextArea maxLength={500} />
              </Form.Item>
            </>
          )}
        </Form>
      </Modal>
    </div>
  );
}
