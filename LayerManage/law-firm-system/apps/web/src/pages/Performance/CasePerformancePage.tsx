import { useEffect, useState } from 'react';
import { Alert, Button, Empty, Form, Input, Select, Space, Tabs, Tag } from 'antd';
import { Link, useSearchParams } from 'react-router';
import { useAuthStore } from '@/stores/authStore';
import Modal from '@/components/DraggableModal';
import Table from '@/components/ResizableTable';
import { get, post } from '@/features/workspaces/api';
import { SettlementSharing } from './SettlementSharing';
import {
  newerRulesAvailable,
  amountInCents,
  displayCents,
  payError,
  payUrl,
  statusName,
  type PayView,
  type Settlement,
} from './case-pay-types';
import { SettlementEditor } from './SettlementEditor';
import { SettlementPolicy } from './SettlementPolicy';
import { AdjustmentDialog, AdjustmentRecords, adjustmentAmount, adjustmentStatus, type AdjustmentEntry } from './SettlementAdjustments';

const month = () => {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
};
export default function CasePerformancePage() {
  const userId = useAuthStore((s) => s.authorization?.userId);
  const canReadCase = useAuthStore((s) => s.hasPermission('case.read'));
  const canReadContract = useAuthStore((s) => s.hasPermission('contract.read'));
  const [params, setParams] = useSearchParams();
  const [period, setPeriod] = useState(() => {
    const requested = params.get('period');
    return requested && /^\d{4}-(0[1-9]|1[0-2])$/.test(requested) ? requested : month();
  }),
    [revision, setRevision] = useState(0),
    [loadedView, setLoadedView] = useState<{ userId: typeof userId; period: string; data: PayView }>();
  const view = loadedView && loadedView.userId === userId && loadedView.period === period ? loadedView.data : undefined;
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [edit, setEdit] = useState<Settlement | 'new'>(),
    [policy, setPolicy] = useState<{ kind: 'rules' | 'routing'; scopeId?: string }>();
  const [action, setAction] = useState<{ row: Settlement; kind: string; title: string }>(),
    [batch, setBatch] = useState<string>(),
    [ids, setIds] = useState<string[]>([]),
    [importing, setImporting] = useState(false);
  const [team, setTeam] = useState<string>(),
    [q, setQ] = useState('');
  const [adjustment, setAdjustment] = useState<{ row: Settlement; entry?: AdjustmentEntry; action: string; title: string }>();
  const [adjustmentIds, setAdjustmentIds] = useState<string[]>([]);
  const [sharingRow, setSharingRow] = useState<Settlement>();
  const tableWidthsKey = (table: string) => `case-performance:${userId ?? 'anonymous'}:${table}`;

  useEffect(() => {
    let active = true;
    get<PayView>(payUrl + '?period=' + period)
      .then((v) => {
        if (active) {
          setLoadedView({ userId, period, data: v });
          setError('');
        }
      })
      .catch((e) => {
        if (active) {
          setError(payError(e));
          setLoadedView(undefined);
        }
      });
    return () => {
      active = false;
    };
  }, [period, revision, userId]);
  useEffect(() => {
    const refreshOnFocus = () => setRevision(value => value + 1);
    window.addEventListener('focus', refreshOnFocus);
    return () => window.removeEventListener('focus', refreshOnFocus);
  }, []);
  const tab = params.get('tab') ?? (view?.sharedLines?.length && !view.rows.length ? 'lines' : 'settlements');
  const refresh = () => {
    setRevision((n) => n + 1);
    setIds([]);
    setAdjustmentIds([]);
    setBatch(undefined);
  };
  const saved = () => {
    setEdit(undefined);
    setPolicy(undefined);
    setNotice('已保存');
    refresh();
  };
  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      setNotice('操作完成');
      setAction(undefined);
      setImporting(false);
      refresh();
    } catch (e) {
      setError(payError(e));
    } finally {
      setBusy(false);
    }
  }
  const matching = (view?.rows ?? []).filter(
    (r) =>
      (!team || (team === 'personal' ? !r.teamId : r.teamId === team)) &&
      [
        r.snapshot.source.caseNo,
        r.snapshot.source.title,
        r.snapshot.source.contractNo,
        ...r.lines.map((l) => l.name),
      ].some((s) => s.includes(q.trim())),
  );
  const filtered = matching.filter(row => row.period === period);
  const ownSharedLines = (view?.sharedLines ?? []).filter(line =>
    (!team || (team === 'personal' ? !line.teamId : line.teamId === team)) &&
      [line.caseNo, line.name].some(value => value.includes(q.trim())));
  const memberLines = [
    ...filtered.flatMap(row => row.lines.map(line => ({ ...line, id: row.id + line.employeeId, row, status: row.status }))),
    ...ownSharedLines.map(line => ({ ...line, id: line.settlementId + line.employeeId, row: undefined })),
  ];
  const adjustments = matching.flatMap(row => (row.adjustments ?? []).filter(entry => entry.period === period).map(entry => ({ ...entry, row })));
  const financeAdjustments = adjustments.filter(entry => entry.row.canFinance &&
    ['APPROVED', 'IN_PAYROLL', 'RECORDED'].includes(entry.status));
  const staleDrafts = filtered.filter((r) => {
    if (!view || !r.canSettle || r.status !== 'DRAFT') return false;
    return r.needsReceiptRecheck || newerRulesAvailable(view, r);
  });
  const submitting = action?.kind === 'submit' ? action.row : undefined;
  const submissionRouting = submitting?.routingStatus;
  const openRouting = (scopeId: string) => {
    setAction(undefined);
    setPolicy({ kind: 'routing', scopeId });
  };
  const remainder = submitting
    ? amountInCents(submitting.pool) -
      submitting.lines.reduce((sum, line) => sum + amountInCents(line.amount), 0n)
    : 0n;
  const responsible = submitting?.responsible ?? submitting?.owner;
  const leaders = responsible
    ? [{ employee: responsible }]
    : (view?.members ?? []).filter(
        (m) => m.professionalTeamId === submitting?.teamId && m.memberRole === 'LEAD',
      );
  const teamName = (r: Settlement) =>
    r.teamId
      ? (view?.teams.find((t) => t.id === r.teamId)?.name ?? '历史团队')
      : '个人办案 · ' + (r.owner?.name ?? '历史人员');
  const sourceCell = (r: Settlement) => (
    <>
      <strong>{r.snapshot.source.title}</strong>
      <br />
      {canReadCase ? (
        <Link to={'/cases/' + encodeURIComponent(r.caseId)}>{r.snapshot.source.caseNo}</Link>
      ) : (
        r.snapshot.source.caseNo
      )}{' '}
      ·{' '}
      {canReadContract && r.snapshot.source.contractId ? (
        <Link to={'/contracts/' + encodeURIComponent(r.snapshot.source.contractId)}>
          {r.snapshot.source.contractNo}
        </Link>
      ) : (
        r.snapshot.source.contractNo || '未登记合同号'
      )}
    </>
  );
  const prompt = (row: Settlement, kind: string, title: string) => (
    <Button
      size="small"
      key={kind}
      onClick={() => {
        setError('');
        setAction({ row, kind, title });
      }}
    >
      {title}
    </Button>
  );
  const buttons = (row: Settlement) => {
    const linked = view?.batches.find((b) => b.id === row.payrollId);
    const editor = row.canSettle && canReadCase;
    const manage = row.canManage;
    const finance = row.canFinance;
    return (
      <Space wrap>
        {editor && row.status === 'DRAFT' && (
          <>
            <Button size="small" onClick={() => setEdit(row)}>
              编辑
            </Button>
            {row.canSubmit && !row.needsReceiptRecheck && prompt(row, 'submit', '提交财务')}
          </>
        )}
        {row.canDeleteDraft && prompt(row, 'delete', '删除草稿')}
        {manage && <Button size="small" onClick={() => setSharingRow(row)}>共享设置</Button>}
        {finance && row.status === 'SUBMITTED' && !row.needsReceiptRecheck && prompt(row, 'confirm', '确认金额')}
        {row.canReview && row.status === 'EXCEPTION_REVIEW' && !row.needsReceiptRecheck && prompt(row, 'review', '专项审核通过')}
        {row.canReview && row.status === 'EXCEPTION_REVIEW' && prompt(row, 'review-return', '专项审核退回')}
        {finance && ['SUBMITTED', 'EXCEPTION_REVIEW', 'CONFIRMED'].includes(row.status) && prompt(row, 'return', '退回修改')}
        {finance &&
          linked?.status === 'APPROVED' &&
          row.status === 'IN_PAYROLL' && !row.needsReceiptRecheck &&
          prompt(row, 'paid', '登记已发放')}
        {row.canAdjust && row.canStartAdjustment &&
          <Button size="small" onClick={() => setAdjustment({ row, action: 'create', title: '发起绩效调整' })}>发起绩效调整</Button>}
        {finance && view?.canImportPayroll &&
          linked?.owner &&
          ['DRAFT', 'REJECTED', 'WITHDRAWN'].includes(linked.status) &&
          prompt(row, 'release', '撤销整批入薪')}
      </Space>
    );
  };
  const financeRows = filtered.filter(
    (r) => r.canFinance && ['CONFIRMED', 'IN_PAYROLL', 'PAID'].includes(r.status),
  );
  const totals = new Map<
    string,
    { id: string; name: string; no: string; amount: bigint; cases: Settlement[]; changes: AdjustmentEntry[] }
  >();
  for (const r of financeRows.filter(row => !row.needsReceiptRecheck || row.status === 'PAID'))
    for (const l of r.lines) {
      const item = totals.get(l.employeeId) ?? {
        id: l.employeeId,
        name: l.name,
        no: l.employeeNo,
        amount: 0n,
        cases: [],
        changes: [],
      };
      item.amount += amountInCents(l.amount);
      item.cases.push(r);
      totals.set(l.employeeId, item);
    }
  for (const entry of financeAdjustments.filter(item => item.status === 'RECORDED' || item.netAmount === item.row.currentNetReceived)) {
    for (const line of entry.changes) {
      const item = totals.get(line.employeeId) ?? {
        id: line.employeeId, name: line.name, no: line.employeeNo, amount: 0n, cases: [], changes: [],
      };
      item.amount += amountInCents(line.amount);
      item.changes.push(entry);
      totals.set(line.employeeId, item);
    }
  }
  return (
    <main className="unified-area-page">
      <div className="unified-area-heading">
        <h1>案件绩效</h1>
        <Space wrap>
          {view && (view.admin || view.canFirm || view.canPersonal || view.leads.length > 0) &&
            <Button onClick={() => setPolicy({ kind: 'rules' })}>规则与授权</Button>}
          {view?.admin && <Button onClick={() => openRouting('personal')}>财务与审批授权</Button>}
          {view?.person && canReadCase && (view.canPersonal || !!view.memberTeams?.length) && (
            <Button type="primary" onClick={() => setEdit('new')}>
              新建结算
            </Button>
          )}
        </Space>
      </div>
      <Space wrap>
        <label>
          结算月份{' '}
          <Input
            type="month"
            value={period}
            onChange={(e) => {
              if (e.target.value) {
                setPeriod(e.target.value);
                setLoadedView(undefined);
                setIds([]);
                setAdjustmentIds([]);
                setBatch(undefined);
              }
            }}
          />
        </label>
        <Select
          aria-label="团队筛选"
          allowClear
          placeholder="全部可见结算"
          style={{ minWidth: 160 }}
          value={team}
          options={[
            { value: 'personal', label: '个人办案' },
            ...(view?.teams ?? []).map((t) => ({ value: t.id, label: t.name })),
          ]}
          onChange={setTeam}
        />
        <Input
          allowClear
          aria-label="筛选案件或成员"
          placeholder="案件、合同编号或成员姓名"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </Space>
      {error && <Alert type="error" title={error} showIcon />}
      {notice && <Alert type="success" title={notice} closable />}
      {staleDrafts.map((r) => (
        <Alert
          key={r.id}
          type="warning"
          showIcon
          title={r.snapshot.source.caseNo + (r.needsReceiptRecheck ? ' 的草稿须按当前净到账重算。' : ' 的草稿保留原规则，可选择按最新默认规则重算。')}
          action={
            <Button size="small" onClick={() => setEdit(r)}>
              重算草稿
            </Button>
          }
        />
      ))}
      <Tabs
        tabBarExtraContent={
          <Button size="small" onClick={refresh}>
            刷新数据
          </Button>
        }
        activeKey={tab === 'finance' && !view?.finance.length ? 'settlements' : tab}
        onChange={(v) => setParams({ tab: v })}
        items={[
          {
            key: 'settlements',
            label: '案件结算',
            children: (
              <Table
                columnWidthsKey={tableWidthsKey('settlements')}
                size="small"
                rowKey="id"
                dataSource={filtered}
                locale={{ emptyText: <Empty description="本月暂无可见结算">
                  {ownSharedLines.length > 0 && <Button type="link" onClick={() => setParams({ tab: 'lines' })}>查看共享给我的分配</Button>}
                </Empty> }}
                expandable={{
                  expandedRowRender: (r) => (
                    <p>
                      承办律师 {r.snapshot.source.lawyer?.name ?? '待关联'} · 代理费{' '}
                      {r.snapshot.source.amount} 元 · 结算时净到账 {r.snapshot.source.received} 元
                      · 当前净到账 {r.currentNetReceived ?? r.snapshot.source.received} 元 · 规则 v
                      {r.snapshot.policyVersion} · {r.snapshot.formula} ·{' '}
                      {Object.entries(r.snapshot.inputs)
                        .map(([k, v]) => k + ' ' + v)
                        .join('，')}{' '}
                      · {r.remark}
                      {r.snapshot.exceptionReasons?.length ? ' · 专项条件 ' + r.snapshot.exceptionReasons.join('、') : ''}
                      {r.snapshot.planReason ? ' · 方案调整 ' + r.snapshot.planReason : ''}
                      {r.snapshot.deductions?.map(item => ' · ' + item.code + ' 扣款 ' + item.amount + ' 元（' + item.reason + '）')}
                    </p>
                  ),
                }}
                columns={[
                  { title: '案件 / 合同编号', key: 'case', width: 260, minWidth: 152, render: (_, r) => sourceCell(r) },
                  { title: '团队 / 个人', key: 'team', width: 160, minWidth: 128, render: (_, r) => teamName(r) },
                  { title: '结算负责人', key: 'responsible', width: 128, minWidth: 110, render: (_, r) => r.responsible?.name ?? r.owner?.name ?? '团队负责人' },
                  { title: '本期基数（元）', dataIndex: 'basisAmount', width: 144, minWidth: 126, align: 'right', className: 'ui-money' },
                  { title: '可分配总额（元）', dataIndex: 'pool', width: 156, minWidth: 140, align: 'right', className: 'ui-money' },
                  { title: '已分配（元）', dataIndex: 'allocatedAmount', width: 128, minWidth: 112, align: 'right', className: 'ui-money' },
                  { title: '剩余可分配（元）', dataIndex: 'remainingAmount', width: 156, minWidth: 140, align: 'right', className: 'ui-money ui-money-primary' },
                  { title: '状态', key: 'status', width: 172, minWidth: 112, render: (_, r) => <Space wrap><Tag>{statusName[r.status]}</Tag>
                    {r.needsReceiptRecheck && <Tag color="orange">{r.status === 'PAID' ? '历史差额待复核' : '净到账待重算'}</Tag>}
                  </Space> },
                  { title: '操作', key: 'actions', width: 200, minWidth: 110, render: (_, r) => buttons(r) },
                ]}
              />
            ),
          },
          {
            key: 'lines',
            label: '成员分配明细',
            children: (
              <Table
                columnWidthsKey={tableWidthsKey('lines')}
                rowKey="id"
                size="small"
                dataSource={memberLines}
                columns={[
                  { title: '成员', key: 'member', width: 144, minWidth: 96, render: (_, l) => l.name + ' · ' + l.employeeNo },
                  { title: '案件', key: 'case', width: 260, minWidth: 152, render: (_, l) => l.row ? sourceCell(l.row) : l.caseNo },
                  {
                    title: '比例（%）',
                    key: 'rate',
                    width: 132,
                    minWidth: 98,
                    render: (_, l) =>
                      l.row?.snapshot.customMemberIds?.includes(l.employeeId)
                        ? l.rate + ' · 个人规则'
                        : l.rate,
                  },
                  { title: '调整额（元）', dataIndex: 'adjustment', width: 128, minWidth: 112, align: 'right', className: 'ui-money' },
                  { title: '调整原因', dataIndex: 'reason', width: 180, minWidth: 110, render: (reason: string) => reason || '—' },
                  { title: '分配金额（元）', dataIndex: 'amount', width: 144, minWidth: 126, align: 'right', className: 'ui-money ui-money-primary' },
                  { title: '状态', key: 'status', width: 128, minWidth: 100, render: (_, l) => statusName[l.status] },
                ]}
              />
            ),
          },
          ...(view && (adjustments.length || tab === 'adjustments') ? [{
            key: 'adjustments', label: '绩效调整记录',
            children: <AdjustmentRecords entries={adjustments} view={view} columnWidthsKey={tableWidthsKey('adjustments')}
              onAction={(entry, action, title) => setAdjustment({ row: entry.row, entry, action, title })} />,
          }] : []),
          ...(view?.finance.length
            ? [
                {
                  key: 'finance',
                  label: '财务月汇总',
                  children: (
                    <>
                      <Table
                        columnWidthsKey={tableWidthsKey('finance-summary')}
                        size="small"
                        rowKey="id"
                        dataSource={[...totals.values()]}
                        expandable={{
                          expandedRowRender: (t) =>
                            <>
                            {t.cases.map((r) => (
                              <div key={r.id}>
                                {r.snapshot.source.caseNo} · {teamName(r)} ·{' '}
                                {r.lines.find((l) => l.employeeId === t.id)?.amount} 元 ·{' '}
                                {statusName[r.status]}
                              </div>
                            ))}
                            {t.changes.map(entry => <div key={entry.id}>{entry.row.snapshot.source.caseNo} · 绩效调整 ·{' '}
                              {entry.changes.find(line => line.employeeId === t.id)?.amount} 元 · {adjustmentStatus[entry.status]}</div>)}
                            </>,
                        }}
                        columns={[
                          { title: '员工编号', dataIndex: 'no', width: 130, minWidth: 90 },
                          { title: '姓名', dataIndex: 'name', width: 140, minWidth: 90 },
                          { title: '案件数', key: 'caseCount', width: 112, minWidth: 90, render: (_, t) => new Set([...t.cases.map(row => row.caseId), ...t.changes.map(entry => entry.row.caseId)]).size },
                          {
                            title: '已确认可入薪及已发放合计（元）',
                            key: 'total',
                            width: 275,
                            minWidth: 240,
                            render: (_, t) => displayCents(t.amount),
                          },
                        ]}
                      />
                      <h3>入薪结算单</h3>
                      <Table
                        columnWidthsKey={tableWidthsKey('payroll-settlements')}
                        size="small"
                        rowKey="id"
                        dataSource={financeRows}
                        rowSelection={{
                          selectedRowKeys: ids,
                          onChange: (keys) => setIds(keys.map(String)),
                          getCheckboxProps: (r) => ({
                            disabled: !view.canImportPayroll || !!r.needsReceiptRecheck ||
                              (r.status !== 'CONFIRMED' &&
                              !['REJECTED', 'WITHDRAWN'].includes(
                                view.batches.find((b) => b.id === r.payrollId)?.status ?? '',
                              )),
                          }),
                        }}
                        columns={[
                          { title: '案件', key: 'case', width: 260, minWidth: 152, render: (_, r) => sourceCell(r) },
                          { title: '金额（元）', dataIndex: 'pool', width: 128, minWidth: 112 },
                          {
                            title: '工资批次',
                            key: 'batch',
                            width: 160,
                            minWidth: 110,
                            render: (_, r) =>
                              view.batches.find((b) => b.id === r.payrollId)?.title ?? '待导入',
                          },
                          { title: '状态', key: 'status', width: 152, minWidth: 112, render: (_, r) => r.needsReceiptRecheck
                            ? <Tag color="orange">{r.status === 'PAID' ? '历史差额待复核' : '净到账待重算'}</Tag>
                            : view.batches.find(b => b.id === r.payrollId)?.status === 'VOID_PENDING'
                              ? <Tag color="orange">工资作废审核中</Tag>
                              : statusName[r.status] },
                        ]}
                      />
                      {financeAdjustments.length > 0 && <>
                        <h3>入薪调整记录</h3>
                        <Table size="small" rowKey="id" dataSource={financeAdjustments} columnWidthsKey={tableWidthsKey('payroll-adjustments')}
                          rowSelection={{ selectedRowKeys: adjustmentIds, onChange: keys => setAdjustmentIds(keys.map(String)),
                            getCheckboxProps: entry => ({ disabled: !view.canImportPayroll || entry.status !== 'APPROVED' ||
                              entry.netAmount !== entry.row.currentNetReceived }) }}
                          columns={[
                            { title: '案件', key: 'case', width: 260, minWidth: 152, render: (_, entry) => sourceCell(entry.row) },
                            { title: '调整金额（元）', key: 'amount', width: 145, minWidth: 126, render: (_, entry) => adjustmentAmount(entry) },
                            { title: '状态', key: 'status', width: 128, minWidth: 100, render: (_, entry) => adjustmentStatus[entry.status] },
                          ]} />
                      </>}
                      {!view.canImportPayroll && (
                        <Alert type="info" showIcon title="导入案件绩效需要工资办理及审批发起权限，请联系角色管理员。" />
                      )}
                      <Space wrap>
                        <Link to="/payroll">工资表与审批</Link>
                        <Select
                          aria-label="工资草稿"
                          disabled={!view.canImportPayroll}
                          placeholder="选择本月工资草稿"
                          notFoundContent="本月暂无可选工资草稿"
                          style={{ minWidth: 180 }}
                          value={batch}
                          options={view.drafts.map((d) => ({ value: d.id, label: d.title }))}
                          onChange={setBatch}
                        />
                        <Button disabled={!view.canImportPayroll || !batch || !ids.length && !adjustmentIds.length} onClick={() => setImporting(true)}>
                          导入所选记录
                        </Button>
                      </Space>
                    </>
                  ),
                },
              ]
            : []),
        ]}
      />
      {view && edit && (
        <SettlementEditor
          view={view}
          period={period}
          columnWidthsKey={tableWidthsKey('editor')}
          refresh={refresh}
          openExisting={(p, caseNo) => {
            setEdit(undefined);
            setTeam(undefined);
            setPeriod(p);
            setQ(caseNo);
            setParams({ tab: 'settlements' });
          }}
          row={edit === 'new' ? undefined : edit}
          close={() => setEdit(undefined)}
          saved={saved}
        />
      )}
      {view && policy && <SettlementPolicy key={policy.kind + ':' + (policy.scopeId ?? '')} view={view}
        routing={policy.kind === 'routing'} initialScope={policy.scopeId} openRouting={view.admin ? openRouting : undefined}
        close={() => setPolicy(undefined)} saved={saved} />}
      {sharingRow && view?.rows.some(row => row.id === sharingRow.id && row.canManage) &&
        <SettlementSharing key={sharingRow.id} settlementId={sharingRow.id} caseNo={sharingRow.snapshot.source.caseNo}
          close={() => setSharingRow(undefined)} changed={refresh} />}
      {view && adjustment && <AdjustmentDialog {...adjustment} view={view} period={period}
        close={() => setAdjustment(undefined)} saved={adjustmentPeriod => {
          setAdjustment(undefined);
          if (adjustmentPeriod) {
            setPeriod(adjustmentPeriod);
            setParams({ tab: 'adjustments' });
          }
          refresh();
        }} />}
      {action && (
        <Modal
          open
          footer={null}
          title={action.title + ' · ' + action.row.snapshot.source.caseNo}
          onCancel={() => setAction(undefined)}
        >
          <Form
            layout="vertical"
            onFinish={(v) =>
              run(() =>
                action.kind === 'release'
                  ? post(payUrl + '/payroll/' + action.row.payrollId + '/release', {
                      version: view?.batches.find((b) => b.id === action.row.payrollId)?.version,
                    })
                  : post(payUrl + '/' + action.row.id + (action.kind === 'paid' ? '/paid' : '/action'), {
                      ...v,
                      remainder: submitting && remainder > 0n ? displayCents(remainder) : undefined,
                      action: action.kind,
                      version: action.row.version,
                      ...(action.kind === 'paid' ? { payrollId: action.row.payrollId } : {}),
                    }),
              )
            }
            initialValues={{
              leaderId: leaders.length === 1 ? leaders[0].employee.id : undefined,
            }}
          >
            {error && <Alert type="error" title={error} />}
            {['return', 'review', 'review-return'].includes(action.kind) && (
              <Form.Item label="办理意见" name="reason" rules={[{ required: true }]}>
                <Input.TextArea />
              </Form.Item>
            )}
            {action.kind === 'release' && (
              <p>
                本次将撤销该工资批次的整笔导入，并恢复全部关联结算单的待入薪状态。尚未提交的工资草稿将恢复至导入前的版本。
              </p>
            )}
            {action.kind === 'paid' && <p>请核对实际发放凭证后登记。系统将检查此工资批次的主任审批记录。</p>}
            {submissionRouting?.message && <Alert showIcon type="warning" title={submissionRouting.message}
              description={view?.admin ? undefined : '请联系超级管理员在案件绩效中配置财务与审批授权。'}
              action={view?.admin && <Button size="small" onClick={() => openRouting(submissionRouting.scopeId)}>前往配置</Button>} />}
            {action.kind === 'submit' && !submissionRouting?.message &&
              <p>确认将本期结算和成员分配提交给授权的财务人员？</p>}
            {submitting && remainder < 0n && (
              <Alert type="error" title={'已超额分配 ' + displayCents(-remainder) + ' 元，请先修改草稿。'} />
            )}
            {submitting && remainder > 0n && (
              <>
                <p>
                  剩余 {displayCents(remainder)} 元将计入所选负责人的调整额。若明细中尚无该负责人，将以 0%
                  提成比例新增一行。
                </p>
                <Form.Item
                  label="差额接收负责人"
                  name="leaderId"
                  rules={[{ required: true, message: '请选择团队负责人' }]}
                >
                  <Select
                    placeholder="选择差额接收人"
                    options={leaders.map(({ employee }) => ({
                      value: employee.id,
                      label: employee.name + ' · ' + employee.employeeNo,
                    }))}
                  />
                </Form.Item>
                {!leaders.length && (
                  <Alert type="warning" title="当前团队没有在任负责人，请先配置负责人或手动分配差额。" />
                )}
              </>
            )}
            {action.kind === 'delete' && <p>确认删除此草稿和对应分配明细？</p>}
            <Button
              loading={busy}
              disabled={!!submitting && (!!submissionRouting?.message || remainder < 0n || (remainder > 0n && !leaders.length))}
              type="primary"
              htmlType="submit"
            >
              确认
            </Button>
          </Form>
        </Modal>
      )}
      {importing && (
        <Modal
          open
          title="导入工资草稿"
          okText="确认导入"
          confirmLoading={busy}
          onCancel={() => setImporting(false)}
          onOk={() =>
            run(() =>
              post(payUrl + '/payroll/' + batch, {
                version: view?.drafts.find((d) => d.id === batch)?.version,
                ids, adjustmentIds,
              }),
            )
          }
        >
          {error && <Alert type="error" title={error} />}已选 {ids.length + adjustmentIds.length}{' '}
          条绩效记录。将按“员工编号”填写“案件绩效”列。请先完成工资草稿的其他编辑，导入后该版本将用于审批。
        </Modal>
      )}
    </main>
  );
}
