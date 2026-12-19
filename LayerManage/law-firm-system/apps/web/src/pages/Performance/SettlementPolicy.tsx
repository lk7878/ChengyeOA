import { useState } from 'react';
import { Alert, Button, Checkbox, Form, Input, Select, Space, Switch } from 'antd';
import Modal from '@/components/DraggableModal';
import { post } from '@/features/workspaces/api';
import { payError, payUrl, type Policy, type PayView, type RoutingConfig } from './case-pay-types';
import { employeeOptions } from './SettlementEditor';

const memberFormula = '可分配金额 * 个人提成比例 / 100';
const tags = (names: string[]) => names.map(name => ({ label: name, value: name }));

function scopeOptions(view: PayView, routing: boolean) {
  const options = [
    ...(view.admin || view.canFirm ? [{ value: 'personal', label: routing ? '律所基础授权' : '律所基础规则' }] : []),
    ...(view.admin ? view.directory : view.person && view.canPersonal ? [view.person] : [])
      .map(person => ({ value: 'personal:' + person.id, label: '个人默认 · ' + person.name })),
    ...view.teams.filter(team => view.admin || view.leads.includes(team.id))
      .map(team => ({ value: team.id, label: '团队默认 · ' + team.name })),
  ];
  return routing ? options.filter(option => option.value === 'personal' ||
    view.policies.some(policy => policy.scopeId === option.value)) : options;
}

export function SettlementPolicy({ view, close, saved, routing = false, initialScope, openRouting }: {
  view: PayView; close: () => void; saved: () => void; routing?: boolean;
  initialScope?: string; openRouting?: (scopeId: string) => void;
}) {
  const options = scopeOptions(view, routing);
  const [scope, setScope] = useState(() => options.find(option => option.value === initialScope)?.value ?? options[0]?.value);
  const policy = view.policies.find(item => item.scopeId === scope);
  const config = scope === 'personal' ? view.firmAuthorization?.config ?? policy : policy;
  return (
    <Modal open width={650} styles={{ body: { maxHeight: '75vh', overflowY: 'auto' } }} footer={null}
      title={routing ? '财务与审批授权' : '规则与授权 · 结算规则'} onCancel={close}>
      <Form layout="vertical">
        <Form.Item label="适用范围">
          <Select showSearch optionFilterProp="label" value={scope} onChange={setScope} options={options} />
        </Form.Item>
      </Form>
      {!routing && scope === 'personal' && <FirmAuthorizationStatus view={view}
        action={openRouting && <Button size="small" onClick={() => openRouting('personal')}>配置律所财务与审批授权</Button>} />}
      {routing
        ? config && <RoutingForm key={scope} view={view} config={config} saved={saved} openRouting={openRouting} />
        : scope && <PolicyForm key={scope} view={view} scope={scope} policy={policy} saved={saved} />}
    </Modal>
  );
}

function PolicyForm({ view, scope, policy, saved }: {
  view: PayView; scope: string; policy?: Policy; saved: () => void;
}) {
  const [form] = Form.useForm();
  const configuration = policy?.configuration;
  const preset=!policy&&view.branchPreset?.scopes.includes(scope)?view.branchPreset:undefined;
  const [advanced, setAdvanced] = useState(configuration?.advanced ?? !!policy);
  const deductionCodes = Form.useWatch('deductionCodes', form) ?? configuration?.deductionCodes ?? [];
  const isFirm = scope === 'personal';
  const employeeId = scope.startsWith('personal:') ? scope.slice('personal:'.length) : undefined;
  const teamId = isFirm || employeeId ? null : scope;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <Form form={form} layout="vertical" initialValues={{
      ...configuration,
      formula: policy?.formula ?? '基数',
      fields: policy?.fields ?? [],
      memberRules: policy?.memberRules ?? [],
    }} onFinish={async values => {
      setBusy(true);
      setError('');
      try {
        await post(payUrl + '/policy', {
          basis: 'received', version: policy?.version ?? 0, mode: teamId ? 'team' : 'personal', teamId, employeeId,
          memberDefaultsOnly: !isFirm,
          ...(preset && values.useBranchPreset ? { branchTemplateVersion:preset.version } : {}),
          configuration: isFirm ? {
            distributionRate: values.distributionRate, deductionCodes: values.deductionCodes,
            minimumRate: values.minimumRate, maximumRate: values.maximumRate,
            adjustmentThreshold: values.adjustmentThreshold, specialDeductionCodes: values.specialDeductionCodes,
          } : undefined,
          advanced, formula: values.formula, fields: values.fields, memberRules: values.memberRules ?? [],
        });
        saved();
      } catch (failure) {
        setError(payError(failure));
      } finally {
        setBusy(false);
      }
    }}>
      {error && <Alert type="error" title={error} />}
      <p>{isFirm ? '律所基础规则用于专项审核及适用范围。' : '选中预设成员后，新建结算自动带入比例。本案可分配比例在结算单填写。'}</p>
      {preset && <Form.Item name="useBranchPreset" valuePropName="checked" extra={'计算字段 · '+['基数',...preset.fields].join('、')}>
        <Checkbox>采用分所第 {preset.version} 版公式 · {preset.formula}</Checkbox>
      </Form.Item>}
      {isFirm && <Form.Item name="distributionRate" label="律所可分配参考比例（%）" extra="本案比例偏离时触发专项审核。">
        <Input inputMode="decimal" />
      </Form.Item>}
      {isFirm && <Form.Item name="deductionCodes" label="可选扣款项目">
        <Select mode="tags" tokenSeparators={[',', '，']} placeholder="输入项目名称后回车" />
      </Form.Item>}
      {isFirm && <fieldset>
        <legend>专项审核条件</legend>
        <p>填写律所制度规定的范围或门槛。留空的条件不触发专项审核。</p>
        <Space wrap>
          <Form.Item name="minimumRate" label="最低成员比例（%）"><Input inputMode="decimal" /></Form.Item>
          <Form.Item name="maximumRate" label="最高成员比例（%）"><Input inputMode="decimal" /></Form.Item>
        </Space>
        <Form.Item name="adjustmentThreshold" label="调整金额审核门槛（元）">
          <Input inputMode="decimal" />
        </Form.Item>
        <Form.Item name="specialDeductionCodes" label="需要审核的专项扣款">
          <Select mode="multiple" options={tags(deductionCodes)} />
        </Form.Item>
      </fieldset>}
      {isFirm && <Form.Item label="高级公式">
        <Switch checked={advanced} onChange={setAdvanced} />
      </Form.Item>}
      {isFirm && advanced && <>
        <Form.Item name="fields" label="自定义数值字段">
          <Select mode="tags" tokenSeparators={[',', '，']} />
        </Form.Item>
        <Form.Item name="formula" label="可分配金额公式" rules={[{ required: true }]}
          extra="可引用基数和自定义数值字段，支持四则运算和括号。">
          <Input maxLength={250} />
        </Form.Item>
      </>}
      <Form.List name="memberRules">
        {(rules, { add, remove }) => (
          <fieldset>
            <legend>成员默认比例</legend>
            {rules.map(({ key, name }) => (
              <div key={key}>
                <Space wrap>
                  <Form.Item name={[name, 'employeeId']} label="分配成员" rules={[{ required: true }]}>
                    <Select showSearch optionFilterProp="label" style={{ minWidth: 180 }} options={employeeOptions(view, teamId)} />
                  </Form.Item>
                  <Form.Item name={[name, 'rate']} label="比例（%）" rules={[{ required: true }]}>
                    <Input inputMode="decimal" />
                  </Form.Item>
                  <Button danger type="link" onClick={() => remove(name)}>移除</Button>
                </Space>
                {isFirm && advanced && <Form.Item name={[name, 'formula']} label="成员计算公式">
                  <Input maxLength={250} placeholder={memberFormula} />
                </Form.Item>}
              </div>
            ))}
            <Button onClick={() => add({ formula: memberFormula })}>添加成员比例</Button>
          </fieldset>
        )}
      </Form.List>
      <Button type="primary" htmlType="submit" loading={busy}>{isFirm ? '保存结算规则' : '保存默认比例'}</Button>
    </Form>
  );
}

function FirmAuthorizationStatus({ view, action }: { view: PayView; action?: React.ReactNode }) {
  const status = view.firmAuthorization?.status;
  return status && <Alert showIcon type={status.message ? 'warning' : 'success'}
    style={{ marginBottom: 12 }} title={status.message ?? '律所基础授权已配置，可提交财务。'} action={action} />;
}

function RoutingForm({ view, config, saved, openRouting }: {
  view: PayView; config: RoutingConfig; saved: () => void; openRouting?: (scopeId: string) => void;
}) {
  const [form] = Form.useForm();
  const inherited = Form.useWatch('routingInherited', form) ?? config.routingInherited;
  const isFirm = config.scopeId === 'personal';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const options = view.accounts.map(user => ({
    value: user.id, label: (user.employee?.name ?? user.username) + '（' + user.username + '）',
  }));
  return (
    <Form form={form} layout="vertical" initialValues={config} onFinish={async values => {
      setError('');
      setBusy(true);
      try {
        await post(payUrl + '/routing', { ...values, financeIds: values.financeIds ?? [], scopeId: config.scopeId,
          version: config.routingVersion });
        saved();
      } catch (failure) {
        setError(payError(failure));
      } finally {
        setBusy(false);
      }
    }}>
      {error && <Alert type="error" title={error} />}
      {!isFirm && <Form.Item name="routingInherited" label="沿用律所基础授权" valuePropName="checked"><Switch /></Form.Item>}
      {(isFirm || inherited) && <FirmAuthorizationStatus view={view}
        action={!isFirm && openRouting && <Button size="small" onClick={() => openRouting('personal')}>配置律所基础授权</Button>} />}
      {!inherited && <>
        <Form.Item name="financeIds" label="可汇总、核对和入薪的财务账号">
          <Select mode="multiple" showSearch optionFilterProp="label" options={options} />
        </Form.Item>
        <Form.Item name="directorId" label="既定工资审批主任" rules={[{ required: true }]}>
          <Select showSearch optionFilterProp="label" options={options} />
        </Form.Item>
        <Form.Item name="exceptionReviewerId" label="专项审核人" extra="负责达到专项条件的方案和已入薪的后续调整。审核人需有案件绩效页面访问权限。">
          <Select allowClear showSearch optionFilterProp="label" options={options} />
        </Form.Item>
      </>}
      <Button type="primary" htmlType="submit" loading={busy}>保存财务与审批授权</Button>
    </Form>
  );
}
