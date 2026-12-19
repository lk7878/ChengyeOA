import Drawer from '@/components/DraggableDrawer';
import Table from '@/components/ResizableTable';
import { useEffect, useEffectEvent, useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Collapse,
  Empty,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Space,
  Spin,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd';
import request from '@/api/request';
import type { ApiResponse } from '@/types';

type Feature = {
  key: string;
  label: string;
  table?: string;
  builtIn?: boolean;
  recommended?: boolean;
  fields: {
    name: string;
    type: string;
    required?: boolean;
    options: { helpText?: string; choices?: { name: string }[] };
  }[];
};
type Manifest = {
  features: Feature[];
  payroll?: boolean;
  performance?: { formula: string; fields: string[] };
  defaults?: { threshold?: number; monthlyLimit?: number; personalLimit?: number };
};
type Release = {
  version: number;
  title: string;
  publishedAt?: string;
  publisher?: string;
  changes: string[];
  manifest?: Manifest;
};
type Catalog = {
  draft: {
    version: number;
    digest: string;
    pending: boolean;
    changes: string[];
    warnings: string[];
    catalog: Manifest;
  };
  releases: Release[];
};
type Office = { id: string; name: string; template: number; edition?: number };
type Result = { id: string; changes: string[]; blockers: string[]; applied: boolean; digest?: string };
const url = '/v1/branch-templates';
const list = (items: string[]) => items.map((x, i) => <div key={i}>{x}</div>);

function Features({
  items: features,
  disabled = false,
  value,
  onChange,
}: {
  items: Feature[];
  disabled?: boolean;
  value: string[];
  onChange: (keys: string[]) => void;
}) {
  const items = features.filter((item) => !item.builtIn);
  const attachments = features.filter((i) => i.fields.some((f) => f.type === 'FILE'));
  const details = (item: Feature) =>
    item.fields
      .map((f) =>
        f.type === 'FILE'
          ? f.name +
            ' · 附件 · ' +
            (f.required ? '必填' : '选填') +
            (f.options.helpText ? ' · ' + f.options.helpText : '')
          : f.name +
            ' · ' +
            f.type +
            (f.options.choices ? '（' + f.options.choices.map((c) => c.name).join('、') + '）' : ''),
      )
      .join('　');
  return (
    <div>
      {!!attachments.length && (
        <Alert
          showIcon
          type="info"
          style={{ marginBottom: 12 }}
          message="附件只复制字段结构"
          description={
            <>
              <div>保留字段名称、填写说明和必填设置。文件、默认值和访问授权均不复制。</div>
              {features
                .filter((i) => i.builtIn)
                .map((i) => (
                  <div key={i.key}>
                    <Tag color="blue">案件标准字段</Tag>
                    {details(i)}
                  </div>
                ))}
              {attachments.some((i) => i.recommended) && (
                <div>开票凭证用于工作表留档，正式开票仍需在开票流程中上传发票。</div>
              )}
            </>
          }
        />
      )}
      {!items.length ? (
        <Typography.Text type="secondary">没有可选扩展表或字段</Typography.Text>
      ) : (
        <>
          <Checkbox
            disabled={disabled}
            indeterminate={value.length > 0 && value.length < items.length}
            checked={value.length === items.length}
            onChange={(e) => onChange(e.target.checked ? items.map((i) => i.key) : [])}
          >
            全部扩展项目（{value.length}/{items.length}）
          </Checkbox>
          <div style={{ maxHeight: 260, overflow: 'auto', marginTop: 8 }}>
            {items.map((i) => (
              <div key={i.key} style={{ padding: '6px 0' }}>
                <Checkbox
                  disabled={disabled}
                  checked={value.includes(i.key)}
                  onChange={(e) =>
                    onChange(e.target.checked ? [...value, i.key] : value.filter((k) => k !== i.key))
                  }
                >
                  <Tag>{i.table ? '空表' : i.fields[0]?.type === 'FILE' ? '附件字段' : '字段'}</Tag>
                  {i.label}
                </Checkbox>
                <div style={{ marginLeft: 24 }}>
                  <Typography.Text type="secondary">{details(i)}</Typography.Text>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

export function BranchTemplates({
  offices,
  current,
  close,
  refresh,
}: {
  offices: Office[];
  current: string;
  close: () => void;
  refresh: () => void;
}) {
  const [data, set] = useState<Catalog>(),
    [busy, spin] = useState(true),
    [tab, select] = useState('apply');
  const [form] = Form.useForm();
  const [keys, pick] = useState<string[]>([]),
    [selected, choose] = useState<string[]>(current ? [current] : []);
  const [version, target] = useState<number>(),
    [fields, include] = useState<string[]>([]),
    [presets, options] = useState<string[]>([]);
  const [results, report] = useState<Result[]>([]),
    [finished, finish] = useState(false);
  const release = data?.releases.find((r) => r.version === version);
  const manifest = release?.manifest;
  const reset = () => {
    report([]);
    finish(false);
  };
  function change(r: Release) {
    reset();
    target(r.version);
    choose((ids) =>
      ids.filter((id) => offices.some((o) => o.id === id && (o.edition ?? o.template) <= r.version)),
    );
    include(r.manifest?.features.filter((f) => !f.builtIn).map((f) => f.key) ?? []);
    options([]);
  }
  function show(c: Catalog) {
    set(c);
    change(c.releases[0]);
    const last = c.releases[0].manifest;
    pick(
      c.draft.catalog.features
        .filter((f) => !f.builtIn && (last ? last.features.some((x) => x.key === f.key) : f.recommended))
        .map((f) => f.key),
    );
    form.resetFields();
    form.setFieldsValue({
      title: '总所业务模板',
      defaults: last?.defaults,
      payroll: last?.payroll ?? false,
      performance: !!last?.performance && !!c.draft.catalog.performance,
    });
  }
  async function load() {
    spin(true);
    try {
      show((await request.get<ApiResponse<Catalog>>(url)).data);
    } catch {
      /* request handles errors */
    } finally {
      spin(false);
    }
  }
  const showInitial = useEffectEvent(show);
  useEffect(() => {
    let active = true;
    request
      .get<ApiResponse<Catalog>>(url)
      .then(({ data }) => {
        if (active) showInitial(data);
      })
      .catch(() => {
        /* request handles errors */
      })
      .finally(() => {
        if (active) spin(false);
      });
    return () => {
      active = false;
    };
  }, []);
  async function publish() {
    if (!data || busy) return;
    spin(true);
    try {
      const values = await form.validateFields();
      await request.post(url + '/publish', { ...values, keys, digest: data.draft.digest, confirmed: true });
      message.success('模板已发布，请选择分所预览差异');
      select('apply');
      await load();
      refresh();
    } catch {
      /* handled by request and form */
    } finally {
      spin(false);
    }
  }
  const ready = results.filter((x) => !x.blockers.length && x.digest && x.changes.length);
  async function execute(apply: boolean) {
    if (busy) return;
    spin(true);
    try {
      const targets = apply
        ? ready.map((x) => ({ id: x.id, digest: x.digest }))
        : selected.map((id) => ({ id }));
      const res = await request.post<ApiResponse<Result[]>>(
        url + (apply ? '/apply' : '/preview'),
        { version, keys: fields, presets, targets, confirmed: apply },
        { timeout: Math.max(60000, targets.length * 60000) },
      );
      report(apply ? results.map((x) => res.data.find((y) => y.id === x.id) ?? x) : res.data);
      finish(apply);
      if (apply) refresh();
    } catch {
      reset();
    } finally {
      spin(false);
    }
  }
  const draft = data?.draft;
  const optional = [
    ...(manifest?.payroll ? [{ label: '空白工资表与计算公式', value: 'payroll' }] : []),
    ...(manifest?.performance
      ? [{ label: '绩效参考公式 · ' + manifest.performance.formula, value: 'performance' }]
      : []),
    ...(manifest?.defaults?.threshold
      ? [{ label: '总所复核起点建议值 ' + manifest.defaults.threshold + ' 元', value: 'approval' }]
      : []),
    ...(manifest?.defaults?.monthlyLimit || manifest?.defaults?.personalLimit
      ? [
          {
            label:
              '智慧办案月预算建议值 · 分所 ' +
              (manifest.defaults.monthlyLimit ?? '未指定') +
              ' / 个人 ' +
              (manifest.defaults.personalLimit ?? '未指定'),
            value: 'smart',
          },
        ]
      : []),
  ];
  return (
    <Drawer
      open
      title="模板版本管理"
      width={900}
      onClose={close}
      closable={!busy}
      maskClosable={!busy}
      keyboard={!busy}
      extra={
        <Button disabled={busy} onClick={load}>
          重新检测总所变化
        </Button>
      }
    >
      <Spin spinning={busy}>
        {!data || !draft ? (
          <Empty description={busy ? '正在检测总所配置' : '暂时无法加载，请重试'} />
        ) : (
          <>
            <Alert
              showIcon
              type="info"
              message="程序功能随系统发布，业务模板由超级管理员审核后分发"
              description="只新增已选结构，保留分所现有记录、字段和独立授权。人员、审批账号及知识库权限由分所单独配置。"
            />
            <Tabs
              activeKey={tab}
              onChange={select}
              items={[
                {
                  key: 'apply',
                  label: '已发布版本与分所升级',
                  disabled: busy,
                  children: (
                    <Space direction="vertical" size={16} style={{ width: '100%' }}>
                      <Select
                        aria-label="目标模板版本"
                        style={{ width: '100%' }}
                        value={version}
                        disabled={busy}
                        options={data.releases.map((r) => ({
                          value: r.version,
                          label:
                            '第 ' +
                            r.version +
                            ' 版 · ' +
                            r.title +
                            (r.publishedAt
                              ? ' · ' +
                                new Date(r.publishedAt).toLocaleDateString() +
                                (r.publisher ? ' · ' + r.publisher : '')
                              : ' · 内置'),
                        }))}
                        onChange={(v) => change(data.releases.find((r) => r.version === v)!)}
                      />
                      {release && (
                        <Collapse
                          size="small"
                          items={[
                            {
                              key: 'changes',
                              label: '查看版本变更（' + release.changes.length + '）',
                              children: list(release.changes),
                            },
                          ]}
                        />
                      )}
                      {manifest && (
                        <Features
                          items={manifest.features}
                          disabled={busy}
                          value={fields}
                          onChange={(v) => {
                            include(v);
                            reset();
                          }}
                        />
                      )}
                      {!!optional.length && (
                        <Checkbox.Group
                          value={presets}
                          disabled={busy}
                          options={optional}
                          onChange={(v) => {
                            options(v as string[]);
                            reset();
                          }}
                        />
                      )}
                      <Table<Office>
                        size="small"
                        pagination={false}
                        rowKey="id"
                        dataSource={offices}
                        rowSelection={{
                          selectedRowKeys: selected,
                          onChange: (v) => {
                            choose(v as string[]);
                            reset();
                          },
                          getCheckboxProps: (o) => ({
                            disabled: busy || (o.edition ?? o.template) > (version ?? 0),
                          }),
                        }}
                        columns={[
                          { title: '分所', dataIndex: 'name' },
                          {
                            title: '当前版本',
                            render: (_, o) =>
                              o.template ? '第 ' + (o.edition ?? o.template) + ' 版' : '未初始化',
                          },
                          {
                            title: '处理方式',
                            render: (_, o) =>
                              !o.template
                                ? '首次初始化'
                                : (o.edition ?? o.template) > (version ?? 0)
                                  ? '不可降级'
                                  : (o.edition ?? o.template) === version
                                    ? '检查缺项'
                                    : '增量升级',
                          },
                        ]}
                      />
                      <Space wrap>
                        <Button
                          type="primary"
                          disabled={!selected.length || busy}
                          onClick={() => execute(false)}
                        >
                          预览差异（{selected.length}）
                        </Button>
                        {!finished && !!ready.length && (
                          <Popconfirm
                            title={'确认应用到 ' + ready.length + ' 家分所？'}
                            description="跳过冲突项所在分所。新增岗位权限会对已有成员生效。"
                            okText="确认应用"
                            cancelText="取消"
                            onConfirm={() => execute(true)}
                          >
                            <Button disabled={busy}>应用到所选分所（{ready.length}）</Button>
                          </Popconfirm>
                        )}
                      </Space>
                      {finished && (
                        <Alert
                          type={results.some((r) => r.blockers.length) ? 'warning' : 'success'}
                          message={
                            '已完成 ' +
                            results.filter((r) => r.applied).length +
                            ' 家，冲突或失败 ' +
                            results.filter((r) => r.blockers.length).length +
                            ' 家。请核对后配置人员和审批流程。'
                          }
                        />
                      )}
                      {results.map((r) => (
                        <Alert
                          key={r.id}
                          type={r.blockers.length ? 'warning' : r.applied ? 'success' : 'info'}
                          message={
                            (offices.find((o) => o.id === r.id)?.name ?? '分所') +
                            ' · ' +
                            (r.blockers.length
                              ? '需核对'
                              : r.applied
                                ? '已应用'
                                : r.changes.length
                                  ? '待确认'
                                  : '无需变更')
                          }
                          description={
                            <>
                              {list(r.blockers)}
                              {list(r.changes)}
                            </>
                          }
                        />
                      ))}
                    </Space>
                  ),
                },
                {
                  key: 'draft',
                  label: draft.pending ? '待审核草稿 · 第 ' + draft.version + ' 版' : '创建新版本',
                  disabled: busy,
                  forceRender: true,
                  children: (
                    <Form form={form} disabled={busy} layout="vertical">
                      <p>
                        {draft.pending
                          ? '已检测到可发布的结构变化，请核对下列项目。'
                          : '总所结构没有新变化，也可调整下发范围和建议值。'}
                      </p>
                      <Form.Item name="title" label="版本名称" rules={[{ required: true, whitespace: true }]}>
                        <Input maxLength={80} />
                      </Form.Item>
                      <Collapse
                        items={[
                          {
                            key: 'changes',
                            label: '检测到的变化（' + draft.changes.length + '）',
                            children: list(draft.changes),
                          },
                          ...(draft.warnings.length
                            ? [
                                {
                                  key: 'skipped',
                                  label: '未自动纳入的字段（' + draft.warnings.length + '）',
                                  children: list(draft.warnings),
                                },
                              ]
                            : []),
                        ]}
                      />
                      <Typography.Title level={5}>标准字段与可选扩展结构</Typography.Title>
                      <Features items={draft.catalog.features} value={keys} onChange={pick} />
                      <Typography.Title level={5}>可选业务配置</Typography.Title>
                      <Form.Item name="payroll" valuePropName="checked">
                        <Checkbox>空白工资表模板（含应发与实发公式）</Checkbox>
                      </Form.Item>
                      {draft.catalog.performance && (
                        <Form.Item name="performance" valuePropName="checked">
                          <Checkbox>绩效参考公式 · {draft.catalog.performance.formula}</Checkbox>
                        </Form.Item>
                      )}
                      <Space wrap>
                        {[
                          ['threshold', '总所复核起点'],
                          ['monthlyLimit', '分所月预算'],
                          ['personalLimit', '个人月预算'],
                        ].map(([key, label]) => (
                          <Form.Item key={key} name={['defaults', key]} label={label + '建议值（元）'}>
                            <InputNumber min={0.01} precision={2} style={{ width: 177 }} />
                          </Form.Item>
                        ))}
                      </Space>
                      <p>建议值供分所配置时确认。发布后不会自动改变任何分所，历史版本保留供查阅。</p>
                      <Popconfirm
                        title="确认已核对模板内容和下发范围？"
                        okText="确认发布"
                        cancelText="取消"
                        onConfirm={publish}
                      >
                        <Button type="primary">审核并发布第 {draft.version} 版</Button>
                      </Popconfirm>
                    </Form>
                  ),
                },
              ]}
            />
          </>
        )}
      </Spin>
    </Drawer>
  );
}
