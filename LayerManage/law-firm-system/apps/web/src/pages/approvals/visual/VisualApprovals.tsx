import Table from '@/components/ResizableTable';
import { PayrollVoidInbox } from '../../Performance/PayrollCorrection';
import RegistrationRecallAction from '@/features/workspaces/RegistrationRecallAction';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { integrationApi, type PayrollBatch } from '@/api/business-integration';
import { Alert, Button, Input, Select, Space, Statistic, Tabs, Tag, message } from 'antd';
import DraggableModal from '@/components/DraggableModal';
import { useAuthStore } from '@/stores/authStore';
import WorkflowDesigner from './WorkflowDesigner';
import AttachmentItem from '@/features/workspaces/AttachmentItem';
import RegistrationContractReview from './RegistrationContractReview';
import WorkflowForm, { RecordPicker } from './WorkflowForm';
import type { RefundReference } from './RelationPicker';
import ApprovalPrint from './ApprovalPrint';
import { displayValue } from './print-format';
import {
  fieldMode,
  recipientRules,
  matches,
  leaveDateFields,
  leaveDateRange,
  starter,
  labels,
  get,
  post,
  errorText,
  type Definition,
  type Instance,
  type Options,
  type Values,
  type TableSchema,
} from './api';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import './workflow.css';

interface Stat {
  counts: Array<{ status: string; _count: number }>;
  nodes: Array<{ nodeName: string; count: number; hours: number }>;
  overdue: number;
  syncFailures: number;
}
const initOptions: Options = { users: [], roles: [], hooks: [] };
function approvalTab(value: string | null, manage: boolean, process: boolean): string {
  const allowed = ['TODO', 'DONE', 'APPLIED', 'CC', ...(process ? ['PAYROLL_VOID'] : []), ...(manage ? ['ALL', 'DESIGN', 'MONITOR'] : [])];
  return value && allowed.includes(value) ? value : 'TODO';
}
function normalizedContractAmount(value: unknown) {
  if (typeof value !== 'string' || !/^\d{1,16}(\.\d{1,2})?$/.test(value.trim())) return undefined;
  const [integer, decimal = ''] = value.trim().split('.');
  return integer.replace(/^0+(?=\d)/, '') + '.' + decimal.padEnd(2, '0');
}

export default function VisualApprovals() {
  const auth = useAuthStore(),
    manage = auth.hasPermission('approval.manage'),
    apply = auth.hasPermission('approval.apply'),
    process = auth.hasPermission('approval.process');
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const payrollId = params.get('payroll');
  const [payroll, setPayroll] = useState<PayrollBatch>();
  const tab = approvalTab(params.get('role'), manage, process);
  const [searchText, setSearchText] = useState('');
  const [options, setOptions] = useState<Options>(initOptions),
    [ownRoles, setOwnRoles] = useState<string[]>([]),
    [definitions, setDefinitions] = useState<Definition[]>([]),
    [allDefinitions, setAllDefinitions] = useState<Definition[]>([]),
    [editing, setEditing] = useState<Definition>();
  const [result, setResult] = useState<{ key: string; rows: Instance[]; total: number; failed?: boolean }>(),
    [page, setPage] = useState(1),
    [query, setQuery] = useState(''),
    [refresh, setRefresh] = useState(0),
    [stats, setStats] = useState<Stat>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [startOpen, setStartOpen] = useState(false),
    [definitionId, setDefinitionId] = useState(''),
    [title, setTitle] = useState(''),
    [values, setValues] = useState<Values>({}),
    [selections, setSelections] = useState<Record<string, string[]>>({}),
    [target, setTarget] = useState('');
  const [detail, setDetail] = useState<Instance>(),
    [draft, setDraft] = useState<Values>({}),
    [remark, setRemark] = useState(''),
    [targets, setTargets] = useState<string[]>([]),
    [nextApprovers, setNextApprovers] = useState<string[]>([]),
    [returnNode, setReturnNode] = useState('');
  const startPayload = useRef('');
  const [startRefund, setStartRefund] = useState<RefundReference>();
  const [returnedRefund, setReturnedRefund] = useState<RefundReference>();
  const [startRefundAmendment, setStartRefundAmendment] = useState<Values>({});
  const [returnedRefundAmendment, setReturnedRefundAmendment] = useState<Values>();
  const [correction, setCorrection] = useState<Instance>(),
    [printing, setPrinting] = useState<Instance>();
  const startKey = useRef(crypto.randomUUID()),
    actionKey = useRef(crypto.randomUUID());
  const bump = () => setRefresh((x) => x + 1);
  useEffect(() => {
    if (!payrollId || !apply) return;
    let active = true;
    integrationApi
      .payrollDetail(payrollId)
      .then(({ data }) => {
        if (!active) return;
        if (data.instance) {
          setError('该工资表已提交审批，请从工资表页面打开已有审批。');
          return;
        }
        setPayroll(data);
        setTitle(data.title);
        setStartOpen(true);
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [payrollId, apply]);
  useEffect(() => {
    get<Options & { ownRoles: string[] }>('/workflows/options')
      .then((o) => {
        setOptions(o);
        setOwnRoles(o.ownRoles);
      })
      .catch((e) => setError(errorText(e)));
  }, []);
  useEffect(() => {
    if (apply)
      get<Definition[]>('/workflows/definitions')
        .then(setDefinitions)
        .catch((e) => setError(errorText(e)));
    if (manage)
      get<Definition[]>('/workflows/definitions?manage=true')
        .then(setAllDefinitions)
        .catch((e) => setError(errorText(e)));
  }, [apply, manage, refresh]);
  const listKey = JSON.stringify([tab, page, query, refresh]);
  const currentList = result?.key === listKey ? result : undefined;
  useEffect(() => {
    let active = true;
    if (tab === 'DESIGN' || tab === 'PAYROLL_VOID') return;
    if (tab === 'MONITOR') {
      get<Stat>('/workflows/stats')
        .then((r) => {
          if (active) setStats(r);
        })
        .catch((e) => setError(errorText(e)));
    } else
      get<{ rows: Instance[]; total: number }>(
        `/workflows/instances?role=${tab}&page=${page}&keyword=${encodeURIComponent(query)}`,
      )
        .then((r) => {
          if (active) setResult({ key: listKey, rows: r.rows, total: r.total });
        })
        .catch((e) => {
          if (!active) return;
          setResult({ key: listKey, rows: [], total: 0, failed: true });
          setError(errorText(e));
        });
    return () => {
      active = false;
    };
  }, [tab, page, query, refresh, listKey]);
  const open = async (id: string) => {
    try {
      const d = await get<Instance>(`/workflows/instances/${id}`);
      setDetail(d);
      setReturnedRefundAmendment(undefined);
      setDraft(d.businessType === 'REIMBURSEMENT' && d.currentNode === 'review' ? {...d.content,approvedAmount:d.content.approvedAmount??d.content.amount} : d.content);
      setNextApprovers(d.nextApproverIds??[]);
      setRemark('');
      setTargets([]);
      setReturnNode('');
      actionKey.current = crypto.randomUUID();
    } catch (e) {
      setError(errorText(e));
    }
  };
  const requestedId = params.get('instance');
  useEffect(() => {
    if (!requestedId) return;
    let live = true;
    get<Instance>(`/workflows/instances/${requestedId}`)
      .then((d) => {
        if (!live) return;
        setDetail(d);
        setReturnedRefundAmendment(undefined);
        setDraft(d.businessType === 'REIMBURSEMENT' && d.currentNode === 'review' ? {...d.content,approvedAmount:d.content.approvedAmount??d.content.amount} : d.content);
      setNextApprovers(d.nextApproverIds??[]);
        setRemark('');
        setTargets([]);
        setReturnNode('');
        actionKey.current = crypto.randomUUID();
      })
      .catch((e) => {
        if (live) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [requestedId]);
  const chosen: Definition | undefined = correction
      ? {
          id: correction.definitionId,
          name: correction.title,
          revision: 0,
          enabled: true,
          version: correction.definitionVersion,
          schema: {
            ...correction.snapshot,
            ...(correction.snapshot.binding
              ? { binding: { ...correction.snapshot.binding, mode: 'UPDATE' } }
              : {}),
          },
        }
      : definitions.find((d) => d.id === definitionId),
    startNode = chosen?.schema.nodes.find((n) => n.type === 'START');
  const editable =
    chosen && startNode
      ? chosen.schema.fields
          .filter(
            (f) =>
              fieldMode(startNode, f.key, ownRoles) === 'EDIT' && !['formula', 'moneyUpper'].includes(f.type),
          )
          .map((f) => f.key)
      : [];
  const startLeave = chosen && leaveDateFields(chosen.schema.fields);
  const startLeaveError = startLeave && leaveDateRange(startLeave, values).error;
  const start = async () => {
    if (!chosen || startLeaveError) return;
    setBusy(true);
    try {
      const content = Object.fromEntries(
        Object.entries(values).filter(
          ([k]) =>
            editable.includes(k) &&
            matches(chosen.schema.fields.find((f) => f.key === k)?.visibleWhen, values),
        ),
      );
      const refund = startRefund && Object.values(content).includes(startRefund.recordId) ? startRefund : undefined;
      if (refund?.missing.length) throw new Error('请先补齐退费资料：' + refund.missing.join('、'));
      if (correction?.caseRefundReview && !Object.keys(startRefundAmendment).length)
        throw new Error('请填写拟更正资料');
      const payload = {
        definitionId,
        title,
        content,
        selections,
        ...(refund ? { caseRefundVersion: refund.version } : {}),
        ...(correction ? { correctionOf: correction.id } : {}),
        ...(correction?.caseRefundReview ? { caseRefundChanges: startRefundAmendment } : {}),
        ...(target ? { targetRecordId: target } : {}),
        ...(payroll && !correction ? { payrollBatchId: payroll.id, payrollVersion: payroll.version } : {}),
      };
      const fingerprint = JSON.stringify(payload);
      if (startPayload.current !== fingerprint) {
        startKey.current = crypto.randomUUID();
        startPayload.current = fingerprint;
      }
      const r = await post<Instance>('/workflows/instances', payload, startKey.current);
      setStartOpen(false);
      setPayroll(undefined);
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.delete('payroll');
          return next;
        },
        { replace: true },
      );
      setDetail(r);
      setDraft(r.content);
      bump();
      message.success('申请已提交');
    } catch (e) {
      message.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const act = async (action: string, targetVersion?: number) => {
    if (!detail) return;
    setBusy(true);
    try {
      const changes = Object.fromEntries(
        Object.entries(draft).filter(
          ([k, v]) =>
            detail.editable.includes(k) &&
            matches(detail.snapshot.fields.find((f) => f.key === k)?.visibleWhen, draft) &&
            JSON.stringify(v) !== JSON.stringify(detail.content[k]),
        ),
      );
      const refund = action === 'RESUBMIT' && returnedRefund && Object.values(draft).includes(returnedRefund.recordId)
        ? returnedRefund : undefined;
      if (refund?.missing.length) throw new Error('请先补齐退费资料：' + refund.missing.join('、'));
      const result = await post<Instance>(
        `/workflows/instances/${detail.id}/actions`,
        {
          action,
          version: detail.version,
          remark,
          ...(['APPROVE', 'RESUBMIT'].includes(action) ? { values: changes } : {}),
          ...(action === 'APPROVE' && detail.registrationAmountReview?.canEdit
            ? { confirmedContractAmount: String(draft.confirmedContractAmount ?? '') } : {}),
          ...(['ADD', 'FORWARD'].includes(action) ? { userIds: targets } : {}),
          ...(action === 'APPROVE' && !detail.branchRouted && detail.currentNode === 'review' && ['OFFICE_SUPPLIES','REIMBURSEMENT'].includes(detail.businessType??'') ? {nextApproverIds:nextApprovers} : {}),
          ...(action === 'RETURN' ? { returnNode } : {}),
          ...(targetVersion ? { targetVersion } : {}),
          ...(refund ? { caseRefundVersion: refund.version } : {}),
          ...(action === 'RESUBMIT' && detail.caseRefundChanges && returnedRefundAmendment
            ? { caseRefundChanges: returnedRefundAmendment } : {}),
        },
        actionKey.current,
      );
      setDetail(result);
      setReturnedRefundAmendment(undefined);
      setDraft(result.content);
      setRemark('');
      setTargets([]);
      actionKey.current = crypto.randomUUID();
      bump();
      message.success('操作成功');
    } catch (e) {
      message.error(errorText(e));
      actionKey.current = crypto.randomUUID();
    } finally {
      setBusy(false);
    }
  };
  const retry = async () => {
    if (!detail?.snapshot.binding) return;
    try {
      const b = detail.snapshot.binding;
      if (b.mode === 'UPDATE') {
        const r = await get<{ record: { version: number } }>(
          `/tables/${b.tableId}/records/${detail.targetRecordId}`,
        );
        DraggableModal.confirm({
          title: '确认重新回写',
          content: `将把本次审批结果写入当前业务记录（版本 ${r.record.version}）。请先核对表格中的最新内容。`,
          onOk: () => act('RETRY_SYNC', r.record.version),
        });
      } else await act('RETRY_SYNC');
    } catch (e) {
      message.error(errorText(e));
    }
  };
  const user = (id: string) => options.users.find((u) => u.id === id)?.name ?? id;
  const status = (s: string) => (
    <Tag
      color={
        s === 'APPROVED' || s === 'SYNCED'
          ? 'green'
          : s === 'FAILED' || s === 'REJECTED'
            ? 'red'
            : s === 'PENDING'
              ? 'gold'
              : undefined
      }
    >
      {labels[s] ?? s}
    </Tag>
  );
  const list = (
    <Table
      rowKey="id"
      className="approval-inbox"
      loading={!currentList}
      dataSource={currentList?.rows ?? []}
      locale={{ emptyText: !currentList ? '正在加载审批记录' : currentList.failed
        ? '加载失败，请刷新重试' : query ? '未找到匹配的审批，请调整搜索条件'
        : tab === 'TODO' ? '暂无待你审批的申请' : '暂无审批记录' }}
      pagination={{ current: page, pageSize: 10, showSizeChanger: false, total: currentList?.total ?? 0, onChange: setPage }}
      columns={[
        { title: '审批标题', dataIndex: 'title', width: 208, render: (title: string, r) =>
          <button className="approval-title" onClick={() => open(r.id)}>{title}</button> },
        { title: '发起人', width: 92, dataIndex: 'applicantId', render: user },
        { title: '状态', width: 92, dataIndex: 'status', render: status },
        { title: '表格同步', width: 102, dataIndex: 'syncStatus', render: status },
        { title: '发起时间', width: 170, dataIndex: 'createdAt', render: (v: string) => new Date(v).toLocaleString() },
        { title: '流程版本', width: 100, dataIndex: 'definitionVersion' },
        { title: '操作', width: 112, fixed: 'right', render: (_, r) =>
          <Button type={tab === 'TODO' ? 'primary' : 'default'} onClick={() => open(r.id)}>
            {tab === 'TODO' ? '去处理' : '查看详情'}
          </Button> },
      ]}
    />
  );
  if (editing)
    return (
      <WorkflowDesigner
        definition={editing}
        options={options}
        onSaved={bump}
        onClose={() => setEditing(undefined)}
      />
    );
  const pending = detail?.tasks.find(
      (t) => t.assigneeId === auth.userInfo?.id && t.status === 'PENDING' && t.visit === detail.visit,
    ),
    node = detail?.snapshot.nodes.find((n) => n.id === detail.currentNode);
  const amountReview = detail?.registrationAmountReview;
  const needsConfirmation = Boolean(amountReview?.canEdit && process);
  const enteredAmount = normalizedContractAmount(draft.confirmedContractAmount);
  const amountMismatch = Boolean(enteredAmount && enteredAmount !== amountReview?.amount);
  const confirmedAmountField = { key: 'confirmedContractAmount', label: '确认合同金额（元）', type: 'text' } as const;
  const showConfirmedAmount = needsConfirmation || Boolean(detail?.confirmedContractAmount);
  const approvalFields = detail?.snapshot.fields ?? [];
  const displayFields = showConfirmedAmount
    ? approvalFields.some(field => field.key === 'contractAmount')
      ? approvalFields.map(field => field.key === 'contractAmount' ? confirmedAmountField : field)
      : [...approvalFields, confirmedAmountField]
    : approvalFields;
  return (
    <div className="wf-page">
      <header>
        <div>
          <h1>审批中心</h1>
        </div>
        <Space wrap>
          <Button href="/office-operations">物品申领 / 日常报销</Button>
          <Button icon={<ReloadOutlined aria-hidden="true" />} onClick={bump}>刷新</Button>
          {apply && (
            <Button
              type="primary"
              icon={<PlusOutlined aria-hidden="true" />}
              onClick={() => {
                setDefinitionId('');
                setCorrection(undefined);
                setPayroll(undefined);
                setValues({});
                setTitle('');
                setSelections({});
                setTarget(params.get('record') ?? '');
                startKey.current = crypto.randomUUID();
                setStartOpen(true);
              }}
            >
              新建申请
            </Button>
          )}
        </Space>
      </header>
      {error && <Alert type="error" showIcon title={error} closable onClose={() => setError('')} />}
      <Tabs
        className="approval-tabs"
        activeKey={tab}
        onChange={(t) => {
          setParams((current) => {
            const next = new URLSearchParams(current);
            next.set('role', t);
            return next;
          });
          setPage(1);
        }}
        items={[
          ...[
            ['TODO', '待我审批'],
            ['DONE', '我已审批'],
            ['APPLIED', '我发起的'],
            ['CC', '抄送我的'],
            ...(manage ? [['ALL', '全部流程']] : []),
          ].map(([key, label]) => ({
            key,
            label,
            children: key === tab && (
              <>
                <div className="approval-query">
                  <strong aria-live="polite">{query ? '搜索结果' : label}
                    {currentList && !currentList.failed && <span>共 {currentList.total} 项</span>}
                  </strong>
                  <Input.Search
                    aria-label="按审批标题查询"
                    placeholder="按审批标题查询"
                    allowClear
                    value={searchText}
                    onChange={e => setSearchText(e.target.value)}
                    style={{ maxWidth: 340 }}
                    onSearch={(q) => {
                      setQuery(q);
                      setPage(1);
                    }}
                  />
                </div>
                {list}
              </>
            ),
          })),
          ...(process ? [{ key: 'PAYROLL_VOID', label: '工资作废审核', children: <PayrollVoidInbox /> }] : []),
          ...(manage
            ? [
                {
                  key: 'DESIGN',
                  label: '流程设计',
                  children: (
                    <>
                      <Button
                        type="primary"
                        onClick={() =>
                          setEditing({ name: '', schema: starter(), version: 0, revision: 1, enabled: false })
                        }
                      >
                        新建自定义流程
                      </Button>
                      <Table
                        rowKey="id"
                        dataSource={allDefinitions}
                        columns={[
                          { title: '流程名称', dataIndex: 'name' },
                          { title: '已发布版本', dataIndex: 'version' },
                          {
                            title: '状态',
                            render: (_, r: Definition) => (
                              <Tag>{r.enabled ? '已启用' : r.version ? '已停用' : '草稿'}</Tag>
                            ),
                          },
                          {
                            title: '操作',
                            render: (_, r: Definition) => (
                              <Space>
                                <Button onClick={() => setEditing(r)}>设计 / 发布</Button>
                                {r.version > 0 && (
                                  <Button
                                    onClick={() =>
                                      post(`/workflows/definitions/${r.id}`, {
                                        name: r.name,
                                        schema: r.schema,
                                        revision: r.revision,
                                        enabled: !r.enabled,
                                      })
                                        .then(bump)
                                        .catch((e) => message.error(errorText(e)))
                                    }
                                  >
                                    {r.enabled ? '停用' : '启用'}
                                  </Button>
                                )}
                              </Space>
                            ),
                          },
                        ]}
                      />
                    </>
                  ),
                },
                {
                  key: 'MONITOR',
                  label: '运行监控',
                  children: stats ? (
                    <>
                      <Space size="large" wrap>
                        {stats.counts.map((c) => (
                          <Statistic key={c.status} title={labels[c.status] ?? c.status} value={c._count} />
                        ))}
                        <Statistic title="超时待办" value={stats.overdue} />
                        <Statistic title="待处理回写异常" value={stats.syncFailures} />
                      </Space>
                      <h3>节点处理耗时</h3>
                      <Table
                        rowKey="nodeName"
                        dataSource={stats.nodes}
                        columns={[
                          { title: '节点', dataIndex: 'nodeName' },
                          { title: '已处理任务数', dataIndex: 'count' },
                          {
                            title: '平均耗时（小时）',
                            dataIndex: 'hours',
                            render: (v: number) => v.toFixed(2),
                          },
                        ]}
                      />
                    </>
                  ) : null,
                },
              ]
            : []),
        ]}
      />
      <DraggableModal
        title={correction ? '提交更正申请' : '新建申请'}
        open={startOpen}
        width={850}
        onCancel={() => {
          setStartOpen(false);
          setPayroll(undefined);
          setParams(
            (current) => {
              const next = new URLSearchParams(current);
              next.delete('payroll');
              return next;
            },
            { replace: true },
          );
        }}
        onOk={start}
        okButtonProps={{ disabled: !!startLeaveError }}
        confirmLoading={busy}
        okText="提交申请"
        destroyOnHidden
      >
        {payroll && !correction && (
          <Alert
            type="info"
            showIcon
            title={'工资审批：' + payroll.title}
            description={`月份：${payroll.period}；提交后冻结文件：${payroll.attachment.fileName}。审批通过表示待发放，不代表已经支付。`}
          />
        )}
        {correction && (
          <Alert
            type="info"
            showIcon
            title={correction.caseRefundReview ? '拟更正资料须重新审批' : '更正单将重新审批，通过后更新原业务记录'}
            description={correction.caseRefundReview ? '更正提交后暂停财务办理，审批通过才更新原退费单。'
              : `原单：${correction.title}。沿用原单的表单和流程版本，保留完整历史。`}
          />
        )}
        <div className="wf-property">
          <label>审批流程</label>
          <Select
            disabled={!!correction}
            style={{ width: '100%' }}
            value={definitionId || undefined}
            placeholder="选择已发布流程"
            options={(correction && chosen ? [chosen] : definitions)
              .filter((d) => !params.get('table') || d.schema.binding?.tableId === params.get('table'))
              .map((d) => ({
                value: d.id,
                label: `${d.schema.category ? d.schema.category + ' / ' : ''}${d.name} · V${d.version}`,
              }))}
            onChange={(id) => {
              setDefinitionId(id);
              setStartRefund(undefined);
              setValues({});
              setSelections({});
              setTitle(definitions.find((d) => d.id === id)?.name ?? '');
            }}
          />
        </div>
        <div className="wf-property">
          <label>申请标题</label>
          <Input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
        </div>
        {chosen && (
          <>
            {chosen.schema.description && (
              <Alert type="info" title="申请说明" description={chosen.schema.description} />
            )}
            {chosen.schema.binding?.mode === 'UPDATE' && (
              <div className="wf-property">
                <label>回写业务记录</label>
                <RecordPicker
                  key={chosen.schema.binding.tableId}
                  tableId={chosen.schema.binding.tableId}
                  value={target || undefined}
                  onChange={id => setTarget(id ?? '')}
                  disabled={!!correction}
                />
              </div>
            )}
            <WorkflowForm
              fields={chosen.schema.fields.filter((f) => fieldMode(startNode!, f.key, ownRoles) !== 'HIDDEN')}
              values={values}
              onChange={setValues}
              users={options.users}
              editable={editable}
              onRefundReady={setStartRefund}
              refundAmendment={correction?.caseRefundReview ? { values: startRefundAmendment, onChange: setStartRefundAmendment } : undefined}
            />
            {chosen.schema.nodes
              .filter((n) => recipientRules(n).some((r) => r.type === 'SELECT'))
              .map((n) => (
                <div key={n.id} className="wf-property">
                  <label>{n.name} · 自选处理人</label>
                  <Select
                    style={{ width: '100%' }}
                    mode="multiple"
                    showSearch
                    optionFilterProp="label"
                    value={selections[n.id]}
                    onChange={(ids) => setSelections({ ...selections, [n.id]: ids })}
                    options={options.users.map((u) => ({ value: u.id, label: u.name }))}
                  />
                </div>
              ))}
          </>
        )}
      </DraggableModal>
      <DraggableModal
        className="approval-detail"
        title={detail?.title ?? '审批详情'}
        open={!!detail}
        width={1050}
        onCancel={() => {
          setDetail(undefined);
          if (requestedId) {
            params.delete('instance');
            setParams(params);
          }
        }}
        footer={null}
        destroyOnHidden
      >
        {detail && (
          <>
            {detail.businessLink && (
              <Alert
                type="info"
                showIcon
                title="业务审核保留原材料及审核规则"
                description={
                  <span>
                    请核对业务材料{detail.businessType === 'SOP_REVIEW' ? '并完成审核清单' : ''}后处理。
                    <a href={detail.businessLink} target="_blank" rel="noreferrer">
                      打开业务记录与材料
                    </a>
                  </span>
                }
              />
            )}
            <Space className="approval-progress" wrap>
              {status(detail.status)}
              <Tag>V{detail.definitionVersion}</Tag>
              <span>发起人：{user(detail.applicantId)}</span>
              {node?.name && <strong>当前节点：{node.name}</strong>}
              <Button
                onClick={() => {
                  DraggableModal.confirm({
                    title: '刷新详情',
                    content: '刷新会丢弃尚未提交的输入。',
                    onOk: () => open(detail.id),
                  });
                }}
              >
                刷新详情
              </Button>
              {detail.snapshot.settings?.printEnabled !== false && (
                <Button onClick={() => setPrinting(detail)}>打印审批单</Button>
              )}
              <RegistrationRecallAction info={detail.registrationRecall} onChanged={async () => { await open(detail.id); setRefresh(n => n + 1); }} />
              {detail.canCorrect && apply && (
                <Button
                  onClick={() => {
                    setCorrection(detail);
                    setStartRefundAmendment({});
                    setDefinitionId(detail.definitionId);
                    setValues(detail.content);
                    setTitle(`更正：${detail.title}`.slice(0, 200));
                    setSelections({});
                    setTarget(detail.targetRecordId ?? '');
                    setDetail(undefined);
                    setStartOpen(true);
                  }}
                >
                  {detail.caseRefundReview ? '发起退费更正' : '提交更正申请'}
                </Button>
              )}
            </Space>
            {detail.payrollVoidStatus && <Alert type="warning" showIcon
              title={detail.payrollVoidStatus === 'APPROVED' ? '该工资批次已作废，原审批作为历史保留' : '该工资批次正在作废审核，暂停登记发放'} />}
            {detail.correctionOf && (
              <p>
                更正原申请：
                <Button type="link" onClick={() => open(detail.correctionOf!)}>
                  查看原单及历史
                </Button>
              </p>
            )}
            {!detail.contractReview && <div className="wf-summary">
              {(detail.snapshot.settings?.summaryFields?.length
                ? detail.snapshot.settings.summaryFields
                : detail.snapshot.fields.slice(0, 3).map((f) => f.key)
              ).map((key) => {
                const f = detail.snapshot.fields.find((f) => f.key === key);
                return f && matches(f.visibleWhen, detail.content) ? (
                  <div key={key}>
                    <small>{f.label}</small>
                    <strong>{f.type === 'relation' ? detail.relationSnapshots?.[key]?.label ?? '已关联业务记录' : displayValue(f, detail.content[key], options.users)}</strong>
                  </div>
                ) : null;
              })}
            </div>}
            {detail.syncStatus === 'FAILED' && (
              <Alert
                type="error"
                showIcon
                title="审批已通过，但表格回写未完成"
                description={
                  <>
                    {detail.syncError}
                    <br />
                    {(manage || detail.applicantId === auth.userInfo?.id) && (
                      <Button onClick={retry}>核对后重试回写</Button>
                    )}
                  </>
                }
              />
            )}
            <Tabs
              items={[
                {
                  key: 'form',
                  label: '表单与办理',
                  children: (
                    <>
                      <WorkflowForm
                        fields={displayFields}
                        afterContractAmount={<>
                          {needsConfirmation && <div className="wf-field">
                            <span>案件管理表登记约定金额（元） {amountReview?.amount ?? '未填写'}</span>
                            {amountMismatch && <Alert type="error" title="金额不一致，可驳回后由申请人核对修改。" />}
                            {!!draft.confirmedContractAmount && !enteredAmount && <Alert type="error" title="请输入有效金额，最多两位小数。" />}
                          </div>}
                          {detail.registrationPrintFiles && (
                          <div className="wf-field">
                            <label>合同附件（打印版）<small> · 只读</small></label>
                            {detail.registrationPrintFiles.ids.length ? detail.registrationPrintFiles.ids.map(id => (
                              <Space key={id}>
                                <AttachmentItem tableId={detail.registrationPrintFiles!.tableId} id={id} />
                              </Space>
                            )) : <span>未上传附件</span>}
                          </div>
                        )}
                        </>}
                        values={detail.confirmedContractAmount ? { ...draft, confirmedContractAmount: detail.confirmedContractAmount } : draft}
                        onChange={setDraft}
                        users={options.users}
                        editable={needsConfirmation ? [...detail.editable, 'confirmedContractAmount'] : detail.editable}
                        instanceId={detail.id}
                        relationSnapshots={detail.relationSnapshots}
                        onRefundReady={pending && node?.type === 'START' && apply ? setReturnedRefund : undefined}
                        refundAmendment={pending && node?.type === 'START' && apply && detail.caseRefundChanges
                          ? { values: returnedRefundAmendment ?? detail.caseRefundChanges, onChange: setReturnedRefundAmendment } : undefined}
                      />
                      {detail.contractReview?.canConfirm && <RegistrationContractReview key={detail.id} detail={detail} onSaved={()=>open(detail.id)}/>}
                      {pending && (process || (node?.type === 'START' && apply)) && (
                        <div className="wf-actions">
                          <label htmlFor="approval-comment">审批意见</label>
                          <Input.TextArea
                            id="approval-comment"
                            autoSize={{ minRows: 3, maxRows: 8 }}
                            placeholder={
                              node?.actions?.remarkRequired
                                ? '审批意见（必填）'
                                : '审批意见（驳回、退回时必填）'
                            }
                            value={remark}
                            maxLength={2000}
                            onChange={(e) => setRemark(e.target.value)}
                          />
                          {!detail.branchRouted && detail.currentNode === 'review' && ['OFFICE_SUPPLIES','REIMBURSEMENT'].includes(detail.businessType??'') && <label>后续审批人（可多选；全部通过才完成，不选择则由本次审批完成）<Select mode="multiple" style={{width:'100%'}} showSearch optionFilterProp="label" value={nextApprovers} onChange={setNextApprovers} options={options.users.filter(u=>u.id!==detail.applicantId&&u.id!==auth.userInfo?.id).map(u=>({value:u.id,label:u.name}))}/></label>}
                          <Space wrap>
                            <Button
                              type="primary"
                              loading={busy}
                              disabled={needsConfirmation && (!enteredAmount || amountMismatch)}
                              onClick={() => act(node?.type === 'START' ? 'RESUBMIT' : 'APPROVE')}
                            >
                              {node?.type === 'START' ? '重新提交' : '同意'}
                            </Button>
                            {node?.type !== 'START' && (
                              <>
                                <Button danger disabled={busy} onClick={() => act('REJECT')}>
                                  驳回
                                </Button>
                                <Select
                                  style={{ width: 200 }}
                                  value={returnNode || undefined}
                                  placeholder="选择退回节点"
                                  options={detail.snapshot.nodes
                                    .filter(
                                      (n) =>
                                        n.id !== detail.currentNode && (!['OFFICE_SUPPLIES','REIMBURSEMENT'].includes(detail.businessType??'') || n.type === 'START') &&
                                        (n.type === 'START' ||
                                          (n.type === 'APPROVAL' &&
                                            detail.logs.some(
                                              (l) => l.nodeId === n.id && l.action === 'ENTER',
                                            ))),
                                    )
                                    .map((n) => ({ value: n.id, label: n.name }))}
                                  onChange={setReturnNode}
                                />
                                <Button
                                  disabled={busy || !returnNode || node?.actions?.return === false}
                                  onClick={() => act('RETURN')}
                                >
                                  退回
                                </Button>
                                <Select
                                  style={{ minWidth: 200, maxWidth: 360 }}
                                  mode="multiple"
                                  showSearch
                                  optionFilterProp="label"
                                  value={targets}
                                  placeholder="选择转办 / 加签人员"
                                  options={options.users.map((u) => ({ value: u.id, label: u.name }))}
                                  onChange={setTargets}
                                />
                                <Button
                                  disabled={busy || targets.length !== 1 || node?.actions?.forward === false}
                                  onClick={() => act('FORWARD')}
                                >
                                  转办
                                </Button>
                                <Button
                                  disabled={busy || !targets.length || node?.actions?.add === false}
                                  onClick={() => act('ADD')}
                                >
                                  加签
                                </Button>
                              </>
                            )}
                          </Space>
                        </div>
                      )}
                      {detail.status === 'PENDING' &&
                        detail.applicantId === auth.userInfo?.id &&
                        apply &&
                        detail.snapshot.settings?.allowWithdraw !== false && (
                          <Button
                            style={{ marginTop: 16 }}
                            danger
                            disabled={busy}
                            onClick={() =>
                              DraggableModal.confirm({ title: '撤回本次申请？', onOk: () => act('WITHDRAW') })
                            }
                          >
                            撤回申请
                          </Button>
                        )}
                    </>
                  ),
                },
                {
                  key: 'history',
                  label: '流程与审计记录',
                  children: (
                    <>
                      <Table
                        rowKey="id"
                        dataSource={detail.tasks}
                        columns={[
                          {
                            title: '节点',
                            dataIndex: 'nodeId',
                            render: (id: string) => detail.snapshot.nodes.find((n) => n.id === id)?.name,
                          },
                          { title: '处理人', dataIndex: 'assigneeId', render: user },
                          { title: '状态', dataIndex: 'status', render: status },
                          { title: '意见', dataIndex: 'remark' },
                          {
                            title: '处理时间',
                            dataIndex: 'processedAt',
                            render: (v: string) => (v ? new Date(v).toLocaleString() : '—'),
                          },
                        ]}
                      />
                      <h3>操作日志</h3>
                      <Table
                        rowKey="id"
                        dataSource={detail.logs}
                        columns={[
                          {
                            title: '时间',
                            dataIndex: 'createdAt',
                            render: (v: string) => new Date(v).toLocaleString(),
                          },
                          { title: '操作人', dataIndex: 'actorId', render: user },
                          { title: '操作', dataIndex: 'action', render: (a: string) => labels[a] ?? a },
                          {
                            title: '节点',
                            dataIndex: 'nodeId',
                            render: (id: string) => detail.snapshot.nodes.find((n) => n.id === id)?.name,
                          },
                          { title: '意见', dataIndex: 'remark' },
                        ]}
                      />
                    </>
                  ),
                },
                {
                  key: 'sync',
                  label: '数据联动',
                  children: (
                    <>
                      <p>表格同步：{status(detail.syncStatus)}</p>
                      {detail.targetRecordId && detail.snapshot.binding && (
                        <Button
                          onClick={() =>
                            get<TableSchema>(`/tables/${detail.snapshot.binding!.tableId}`)
                              .then((d) => navigate(`/workspaces?base=${d.table.baseId}&table=${d.table.id}`))
                              .catch((e) => message.error(errorText(e)))
                          }
                        >
                          打开关联工作表
                        </Button>
                      )}
                      <Table
                        rowKey="id"
                        dataSource={detail.deliveries}
                        columns={[
                          { title: '接口投递', dataIndex: 'status', render: status },
                          { title: '尝试次数', dataIndex: 'attempts' },
                          { title: '信息', dataIndex: 'error' },
                        ]}
                      />
                    </>
                  ),
                },
              ]}
            />
          </>
        )}
      </DraggableModal>
      <ApprovalPrint
        instance={printing}
        users={options.users}
        printer={user(auth.userInfo?.id ?? '')}
        onClose={() => setPrinting(undefined)}
      />
    </div>
  );
}
