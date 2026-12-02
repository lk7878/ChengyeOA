import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Form, Input, Select, Space, Tag } from 'antd';
import Modal from '@/components/DraggableModal';
import Table from '@/components/ResizableTable';
import { get, post } from '@/features/workspaces/api';
import {
  applicablePolicy,
  amountInCents,
  displayCents,
  newerRulesAvailable,
  payError,
  payUrl,
  type Deduction,
  type PayView,
  type Settlement,
  type Source,
} from './case-pay-types';

type Props = { view: PayView; period: string; row?: Settlement; close: () => void; saved: () => void; columnWidthsKey?: string };
type Preview = { pool: string; allocatedAmount: string; remainingAmount: string; lines: { employeeId: string; amount: string }[] };
type SourceOption = Source | { id: string; caseNo: string; unavailableReason: string };
type SourceSearchResult = { revision: number } & ({ options: SourceOption[] } | { error: string });

function sourceLabel(source: SourceOption) {
  return source.caseNo + ' · ' + ('unavailableReason' in source
    ? source.unavailableReason
    : source.title + (source.existing ? '（已有结算）' : ''));
}

export function SettlementEditor({
  view,
  period,
  columnWidthsKey,
  row,
  close,
  saved,
  refresh,
  openExisting,
}: Props & { refresh: () => void; openExisting: (period: string, caseNo: string) => void }) {
  const memberTeams = view.memberTeams ?? view.leads;
  const [team, setTeam] = useState<string | null>(row ? row.teamId : (view.leads[0] ?? (view.canPersonal === false ? memberTeams[0] : undefined) ?? null));
  const [allocatedCost, setAllocatedCost] = useState(row?.allocatedCost ?? '0');
  const [monthlyAmount, setMonthlyAmount] = useState('');
  const scope = team ?? 'personal:' + view.person?.id;
  const budget = view.costs.find((c) => c.scope === scope);
  const usedCost = view.rows
    .filter((r) => (team ? r.teamId === team : r.ownerEmployeeId === view.person?.id) && r.id !== row?.id)
    .reduce((sum, r) => sum + amountInCents(r.allocatedCost), 0n);
  const [source, setSource] = useState(row?.snapshot.source);
  const [sourceSearch, setSourceSearch] = useState({ query: '', revision: 0, immediate: true });
  const [sourceResult, setSourceResult] = useState<SourceSearchResult>();
  const [basis, setBasis] = useState(row?.needsReceiptRecheck ? row.currentNetReceived ?? '' : row?.basisAmount ?? '');
  const [recalculate, setRecalculate] = useState(false);
  const [enteredCaseRate, setEnteredCaseRate] = useState(row?.snapshot.caseDistributionRate);
  const [preview, setPreview] = useState<{ key: string; value?: Preview; error?: string }>();
  const [responsible, setResponsible] = useState(row
    ? row.responsibleEmployeeId ?? row.ownerEmployeeId ?? (row.teamId && view.leads.includes(row.teamId) ? view.person?.id : undefined)
    : view.person?.id);
  const [planReason, setPlanReason] = useState(row?.snapshot.planReason ?? '');
  const [deductions, setDeductions] = useState<Deduction[]>(row?.snapshot.deductions ?? []);
  const [inputs, setInputs] = useState<Record<string, string>>(row?.snapshot.inputs ?? {});
  const nextLine = useRef(0);
  const [lines, setLines] = useState(
    (row?.lines ?? []).map((l) => ({
      key: l.employeeId,
      employeeId: l.employeeId,
      rate: l.rate,
      adjustment: l.adjustment,
      reason: l.reason,
    })),
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const current = applicablePolicy(view, team, row?.ownerEmployeeId ?? undefined);
  const calculation = row?.snapshot.calculation;
  const pinned = !!row && !recalculate;
  const changedDefault = !!row && newerRulesAvailable(view, row);
  const staleLegacy = !!row && !calculation && !!current &&
    (row.snapshot.policyVersion !== current.version || row.policyId !== current.scopeId);
  const p = pinned && calculation ? {
    ...calculation, scopeId: row.policyId, version: row.snapshot.policyVersion,
    teamInputFields: usedFields(calculation.fields, calculation.formula),
    memberRules: calculation.memberRules.map(rule => ({
      ...rule, inputFields: usedFields(calculation.fields, rule.formula),
    })),
  } : current;
  const usesCaseRate = !row || row.snapshot.caseDistributionRate !== undefined || recalculate;
  const caseRate = enteredCaseRate ?? p?.configuration?.distributionRate ?? '';
  const memberRule = (employeeId: string) => p?.memberRules?.find(rule => rule.employeeId === employeeId);
  const inputFields = new Set([
    ...(!usesCaseRate ? p?.teamInputFields ?? [] : []),
    ...lines.flatMap(line => memberRule(line.employeeId)?.inputFields ?? []),
  ]);
  const termCodes = pinned ? row.snapshot.firmTerms?.deductionCodes : view.policies.find(rule => rule.scopeId === 'personal')?.configuration?.deductionCodes;
  const deductionCodes = [...new Set([...termCodes ?? [], ...p?.configuration?.deductionCodes ?? []])];
  const responsibleOptions = view.members.filter(m => m.professionalTeamId === team && m.memberRole === 'LEAD')
    .map(m => ({ value: m.employee.id, label: m.employee.name }));
  if (responsible && !responsibleOptions.some(item => item.value === responsible)) {
    responsibleOptions.unshift({ value: responsible, label: row?.responsible?.name ?? view.person?.name ?? '原负责人' });
  }
  const selectedBasis = row?.needsReceiptRecheck || recalculate ? row?.currentNetReceived ?? basis : basis;
  const members = employeeOptions(view, team);
  const currentSourceResult = sourceResult?.revision === sourceSearch.revision ? sourceResult : undefined;
  const sourceOptions = currentSourceResult && 'options' in currentSourceResult ? currentSourceResult.options : [];
  const sourceError = currentSourceResult && 'error' in currentSourceResult ? currentSourceResult.error : undefined;
  const loadingSources = !row && !currentSourceResult;
  useEffect(() => {
    if (row) return;

    let active = true;
    const { query, revision, immediate } = sourceSearch;
    const url = payUrl + '/sources?q=' + encodeURIComponent(query.trim()) +
      (team ? '&teamId=' + encodeURIComponent(team) : '');
    async function loadSources() {
      try {
        const options = await get<SourceOption[]>(url);
        if (active) setSourceResult({ revision, options });
      } catch (failure) {
        if (active) setSourceResult({ revision, error: payError(failure) });
      }
    }

    let timer: number | undefined;
    if (immediate) void loadSources();
    else timer = window.setTimeout(loadSources, 250);

    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [row, sourceSearch, team]);
  function changeScope(id: string | null) {
    setTeam(id);
    setSourceSearch(previous => ({ query: '', revision: previous.revision + 1, immediate: true }));
    setSource(undefined);
    setLines([]);
    setInputs({});
    setBasis('');
    setEnteredCaseRate(undefined);
    setError('');
    setMonthlyAmount('');
    setAllocatedCost('0');
    setDeductions([]);
    setResponsible(view.person?.id);
  }
  async function run(fn: () => Promise<void>) {
    setError('');
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(payError(e));
    } finally {
      setBusy(false);
    }
  }
  const update = (i: number, key: keyof (typeof lines)[number], value: string) =>
    setLines(lines.map((l, n) => (n === i ? { ...l, [key]: value } : l)));
  const ready = !!p && !!source && !source.existing && (!staleLegacy || recalculate) &&
    (!usesCaseRate || /^\d{1,3}(?:\.\d{1,4})?$/.test(caseRate) && Number(caseRate) <= 100) &&
    [...inputFields].every(field => /^-?\d+(?:\.\d+)?$/.test(inputs[field] ?? '')) &&
    /^\d+(?:\.\d{1,2})?$/.test(allocatedCost) &&
    deductions.every(item => item.code && /^\d+(?:\.\d{1,2})?$/.test(item.amount) && item.reason.trim());
  const payload = {
    id: row?.id, version: row?.version, teamId: team, mode: team ? 'team' : 'personal',
    policyId: p?.scopeId, caseId: source?.id, period, basisAmount: selectedBasis,
    caseDistributionRate: usesCaseRate ? caseRate : undefined,
    responsibleEmployeeId: responsible, allocatedCost, planReason, deductions, recalculate,
    policyVersion: p?.version, inputs,
    lines: lines.map(({ employeeId, rate, adjustment, reason }) => ({ employeeId, rate, adjustment, reason })),
  };
  const completeLines = payload.lines.filter(line => line.employeeId && line.rate !== '' &&
    /^-?\d+(?:\.\d{1,2})?$/.test(line.adjustment));
  const hasIncompleteLines = completeLines.length !== payload.lines.length;
  const key = ready ? JSON.stringify({ ...payload, lines: completeLines }) : '';
  useEffect(() => {
    if (!key) return;
    let active = true;
    const timer = window.setTimeout(() => {
      post<Preview>(payUrl + '/preview', JSON.parse(key)).then(value => {
        if (active) setPreview({ key, value });
      }).catch(failure => {
        if (active) setPreview({ key, error: payError(failure) });
      });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [key]);
  const currentPreview = preview?.key === key ? preview : undefined;
  const balance = currentPreview?.value;
  const exceeds = !!balance && amountInCents(balance.remainingAmount) < 0n;
  return (
    <Modal
      open
      width={840}
      title={row ? '编辑案件结算' : '新建案件结算'}
      onCancel={close}
      confirmLoading={busy}
      okText={recalculate || row?.needsReceiptRecheck ? '重新计算并保存' : '保存草稿'}
      okButtonProps={{ disabled: !ready || hasIncompleteLines || exceeds }}
      onOk={() => run(async () => {
        await post(payUrl + '/save', payload);
        saved();
      })}
    >
      {error && <Alert type="error" title={error} />}
      <Form layout="vertical">
        {row?.needsReceiptRecheck && <Alert type="info" title="净到账已变化，保存时将按当前净到账重新计算。" />}
        {row && current && <Checkbox checked={recalculate} onChange={event => setRecalculate(event.target.checked)}>
          改用最新默认规则重新计算{changedDefault ? '（有新版本）' : ''}
        </Checkbox>}
        {recalculate && <Alert type="info" title="请核对成员输入和扣款项目后保存新版本。" />}
        <Space wrap>
          <Form.Item label="结算月份">{period}</Form.Item>
          <Form.Item label="办案方式">
            <Select
              aria-label="办案方式"
              value={team ? 'team' : 'personal'}
              disabled={!!row || busy}
              options={[
                { value: 'team', label: '团队办案', disabled: !memberTeams.length },
                { value: 'personal', label: '个人办案', disabled: view.canPersonal === false },
              ]}
              onChange={(v) => changeScope(v === 'team' ? memberTeams[0] : null)}
            />
          </Form.Item>
          {team && (
            <Form.Item label="专业团队">
              <Select
                style={{ minWidth: 180 }}
                value={team}
                disabled={!!row || busy}
                options={view.teams
                  .filter(t => memberTeams.includes(t.id))
                  .map((t) => ({ value: t.id, label: t.name }))}
                onChange={changeScope}
              />
            </Form.Item>
          )}
        </Space>
        {!p && <Alert type="info" title="请在「规则与授权」保存适用范围的默认规则。" />}
        {team && <Form.Item label="本单结算负责人">
          <Select value={responsible} options={responsibleOptions} onChange={setResponsible} disabled={!view.leads.includes(team)} />
        </Form.Item>}
        {!row && (
          <Form.Item label="查找关联案件">
            <Space.Compact block>
              <Input
                allowClear
                aria-label="搜索关联案件"
                placeholder="案件编号、名称或合同编号"
                value={sourceSearch.query}
                onChange={event => {
                  const query = event.target.value;
                  setSourceSearch(previous => ({ query, revision: previous.revision + 1, immediate: !query.trim() }));
                }}
              />
              <Button
                onClick={() => setSourceSearch(previous => ({ ...previous, revision: previous.revision + 1, immediate: true }))}
              >
                查找
              </Button>
            </Space.Compact>
            <Select
              style={{ width: '100%' }}
              placeholder="选择案件"
              aria-label="选择案件"
              loading={loadingSources}
              notFoundContent={loadingSources ? '正在加载案件…' : sourceError ? '案件加载失败，请点击查找重试' : '未找到符合当前范围的案件'}
              value={source?.id}
              labelRender={({ label }) => source ? sourceLabel(source) : label}
              options={sourceOptions.map((s) => ({
                value: s.id,
                disabled: 'unavailableReason' in s,
                label: sourceLabel(s),
              }))}
              onChange={(id) => {
                const selected = sourceOptions.find((s): s is Source => s.id === id && !('unavailableReason' in s));
                setSource(selected);
                setBasis(selected?.received ?? '');
              }}
            />
            {sourceError && <Alert type="warning" showIcon title={sourceError} />}
          </Form.Item>
        )}
        {source?.existing && (
          <Alert
            type="info"
            title="该案件已有结算主单"
            action={
              source.existing.period && (
                <Button onClick={() => openExisting(source.existing!.period!, source.caseNo)}>
                  查看已有主单
                </Button>
              )
            }
          />
        )}
        {source && (
          <p>
            {source.title} · 合同 {source.contractNo || '待登记'} · 承办律师 {source.lawyer?.name || '待关联'}{' '}
            · 合同或代理费 {source.amount} 元 · 累计净到账 {row?.currentNetReceived ?? source.received} 元
          </p>
        )}
        {p && (
          <>
            <p><Tag>规则 v{p.version}</Tag>{!usesCaseRate && '可分配金额 = ' + p.formula}</p>
            <Space wrap>
              <Form.Item label="本期基数（元，取自累计净到账）">
                <Input aria-label="本期基数" value={selectedBasis} readOnly />
              </Form.Item>
              {usesCaseRate && <Form.Item label="本案可分配比例（%）" required
                extra="以累计净到账为基数。">
                <Input aria-label="本案可分配比例" inputMode="decimal" value={caseRate} onChange={event => setEnteredCaseRate(event.target.value)} />
              </Form.Item>}
              {p.fields
                .filter((field) => inputFields.has(field))
                .map((f) => (
                  <Form.Item label={f} key={f}>
                    <Input
                      value={inputs[f] ?? ''}
                      onChange={(e) => setInputs({ ...inputs, [f]: e.target.value })}
                    />
                  </Form.Item>
                ))}
            </Space>
          </>
        )}
        {p && deductionCodes.length > 0 && <fieldset>
          <legend>扣款项目</legend>
          {deductions.map((deduction, index) => <Space key={index} wrap>
            <Select aria-label="扣款项目" value={deduction.code || undefined}
              options={deductionCodes.filter(code => code === deduction.code || !deductions.some(d => d.code === code))
                .map(code => ({ value: code, label: code }))}
              style={{ minWidth: 140 }}
              onChange={code => setDeductions(deductions.map((item, i) => i === index ? { ...item, code } : item))} />
            <Input aria-label="扣款金额" placeholder="金额" value={deduction.amount}
              onChange={event => setDeductions(deductions.map((item, i) => i === index ? { ...item, amount: event.target.value } : item))} />
            <Input aria-label="扣款原因" placeholder="原因" value={deduction.reason}
              onChange={event => setDeductions(deductions.map((item, i) => i === index ? { ...item, reason: event.target.value } : item))} />
            <Button type="link" danger onClick={() => setDeductions(deductions.filter((_, i) => i !== index))}>移除</Button>
          </Space>)}
          <Button disabled={deductions.length >= deductionCodes.length}
            onClick={() => setDeductions([...deductions, { code: '', amount: '', reason: '' }])}>添加扣款</Button>
        </fieldset>}
        {p && (
          <details>
            <summary>月度成本分摊</summary>
            <p>
              本月成本 {budget?.amount ?? '0'} 元，其他结算已分摊 {displayCents(usedCost)} 元。
            </p>
            <Space wrap>
              {(!team && (!row || row.ownerEmployeeId === view.person?.id) || team && view.leads.includes(team)) && <Form.Item label="本月成本总额（元）">
                <Space.Compact>
                  <Input
                    value={monthlyAmount}
                    placeholder={budget?.amount ?? '0'}
                    onChange={(e) => setMonthlyAmount(e.target.value)}
                  />
                  <Button
                    disabled={busy || !monthlyAmount}
                    onClick={() =>
                      run(async () => {
                        await post(payUrl + '/cost', {
                          mode: team ? 'team' : 'personal',
                          teamId: team,
                          period,
                          amount: monthlyAmount,
                          version: budget?.version ?? 0,
                        });
                        setMonthlyAmount('');
                        refresh();
                      })
                    }
                  >
                    保存月度成本
                  </Button>
                </Space.Compact>
              </Form.Item>}
              <Form.Item label="从本案扣除的成本（元）">
                <Input value={allocatedCost} onChange={(e) => setAllocatedCost(e.target.value)} />
              </Form.Item>
            </Space>
          </details>
        )}
        <Form.Item label="方案调整说明">
          <Input.TextArea value={planReason} onChange={event => setPlanReason(event.target.value)} maxLength={300} />
        </Form.Item>
        <Table
          columnWidthsKey={columnWidthsKey}
          rowKey="key"
          size="small"
          pagination={false}
          dataSource={lines}
          columns={[
            {
              title: '分配成员',
              key: 'member',
              width: 170,
              minWidth: 120,
              render: (_, l, i) => (
                <Select
                  aria-label="分配成员"
                  showSearch
                  optionFilterProp="label"
                  style={{ width: '100%' }}
                  value={l.employeeId || undefined}
                  options={members.filter(
                    (m) => !lines.some((other, n) => n !== i && other.employeeId === m.value),
                  )}
                  onChange={employeeId => setLines(lines.map((item, index) => index === i
                    ? { ...item, employeeId, rate: memberRule(employeeId)?.rate ?? '' } : item))}
                />
              ),
            },
            {
              title: '提成比例（%）',
              key: 'rate',
              width: 132,
              minWidth: 112,
              render: (_, l, i) => {
                const rule = memberRule(l.employeeId);
                return rule && !usesCaseRate && !p?.configuration ? (
                  <span>{rule.rate}% · 个人规则</span>
                ) : (
                  <Input
                    aria-label="rate"
                    placeholder="待填写"
                    title={rule && '默认比例 ' + rule.rate + '%，调整须填写原因'}
                    value={l.rate}
                    onChange={(e) => update(i, 'rate', e.target.value)}
                  />
                );
              },
            },
            { title: '分配金额（元）', key: 'amount', width: 128, minWidth: 116, render: (_, line) => balance?.lines.find(item => item.employeeId === line.employeeId)?.amount ?? '—' },
            ...(['adjustment', 'reason'] as const).map((k, i) => ({
              title: ['调整额（元）', '调整原因'][i],
              key: k,
              width: k === 'adjustment' ? 120 : 150,
              minWidth: k === 'adjustment' ? 106 : 96,
              render: (_: unknown, l: (typeof lines)[number], n: number) => (
                <Input value={l[k]} aria-label={k} onChange={(e) => update(n, k, e.target.value)} />
              ),
            })),
            {
              title: '操作',
              key: 'actions',
              width: 82,
              render: (_, __, i) => (
                <Button type="link" danger onClick={() => setLines(lines.filter((_, n) => i !== n))}>
                  移除
                </Button>
              ),
            },
          ]}
        />
        <Button
          onClick={() => setLines([...lines, { key: 'new-' + ++nextLine.current, employeeId: '', rate: '', adjustment: '0', reason: '' }])}
        >
          添加成员分配
        </Button>
        {source && !source.existing && <>
          {balance && <Alert showIcon type={exceeds ? 'error' : 'info'}
            title={exceeds
              ? '已超额分配 ' + displayCents(-amountInCents(balance.remainingAmount)) + ' 元'
              : '剩余可分配 ' + balance.remainingAmount + ' 元'}
            description={'可分配总额 ' + balance.pool + ' 元 · 已分配 ' + balance.allocatedAmount + ' 元' +
              (hasIncompleteLines ? ' · 按已填写的成员计算' : '')}
          />}
          {currentPreview?.error && <Alert type="warning" showIcon title={currentPreview.error} />}
          {hasIncompleteLines && <p>请填写各成员的分配比例，填入 0 可明确该成员的比例。</p>}
        </>}
      </Form>
    </Modal>
  );
}

export function employeeOptions(view: PayView, team: string | null) {
  const people = team
    ? view.members.filter((m) => m.professionalTeamId === team).map((m) => m.employee)
    : view.directory;
  return people.map((p) => ({ value: p.id, label: p.name + ' · ' + p.employeeNo }));
}

function usedFields(fields: string[], formula: string) {
  const references = new Set(formula.match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? []);
  return fields.filter(field => references.has(field));
}
