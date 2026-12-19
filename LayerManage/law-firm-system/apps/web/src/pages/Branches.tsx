import Modal from '@/components/DraggableModal';
import Table from '@/components/ResizableTable';
import { BranchTemplates } from './BranchTemplates';
import { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  Form,
  InputNumber,
  Input,
  Popconfirm,
  Row,
  Select,
  Space,
  Tag,
  Typography,
  message,
} from 'antd';
import { CaseNumbering } from '@/features/workspaces/CaseNumbering';
import { Link } from 'react-router';
import request from '@/api/request';
import type { ApiResponse } from '@/types';
import { useAuthStore } from '@/stores/authStore';

const api = '/v1/branches';
type Option = { id: string; label: string; lawyer?: boolean; smart?: boolean };
type Info = {
  branches: { id: string; name: string; configured: boolean; edition?: number; template: number }[];
  posts: { key: string; department: string; name: string }[];
  modules: string[];
  latest: number;
  statementUrl?: string;
};
type Preview = {
  mode: 'TRIAL' | 'LIVE' | null;
  name: string;
  code: string;
  id: string;
  revision: number;
  template: number;
  edition?: number;
  structure?: {
    rollout?: {
      defaults?: { threshold?: number; monthlyLimit?: number; personalLimit?: number };
      performance?: { formula: string; fields: string[] };
      payroll?: boolean;
    };
  };
  blocked: boolean;
  settings: { members?: Record<string, string[]> };
  warnings: string[];
  people: Option[];
  headOffice: Option[];
  departments: { name: string; exists: boolean }[];
  pending: { version: number; title: string }[];
};
const options = (people: Option[]) => people.map((p) => ({ value: p.id, label: p.label }));
const get = async <T,>(path: string) => (await request.get<ApiResponse<T>>(api + path)).data;
const post = async <T,>(path: string, data: unknown) =>
  (await request.post<ApiResponse<T>>(api + path, data)).data;

type UpdatePlan = { revision: number; changes: string[]; blockers: string[]; digest: string; latest: number };
type ResetPlan = {
  changes: string[];
  revision: number;
  name: string;
  code: string;
  blockers: string[];
  token: string;
  expires: number;
  summary: { tables: number; records: number; items: number; documents: number; grants: number };
};
function Maintenance({
  preview,
  busy,
  spin,
  reload,
}: {
  preview: Preview;
  busy: boolean;
  spin: (value: boolean) => void;
  reload: () => void;
}) {
  const [plan, setPlan] = useState<UpdatePlan>();
  const [reset, setReset] = useState<ResetPlan>();
  const [dialog, show] = useState<'reset' | 'activate'>();
  const [code, type] = useState('');

  const trial = preview.mode === 'TRIAL';
  const path = '/' + preview.id + '/';
  async function run(action: 'updates' | 'upgrade' | 'reset-preview' | 'reset' | 'activate') {
    if (busy) return;
    spin(true);
    try {
      if (action === 'updates') {
        setPlan(undefined);
        const result = await get<UpdatePlan>(path + action);
        if (result.revision !== preview.revision) {
          message.warning('分所配置已变化，请刷新配置');
          return;
        }
        setPlan(result);
        return;
      }
      if (action === 'reset-preview') {
        const result = await post<ResetPlan>(path + action, {});
        if (result.revision !== preview.revision || result.code !== preview.code) {
          message.warning('分所配置已变化，请刷新配置');
          return;
        }
        type('');
        setReset(result);
        show('reset');
        return;
      }
      const result = await post<{ backupId?: string }>(path + action, {
        revision: preview.revision,
        confirmed: true,
        ...(action === 'upgrade'
          ? { digest: plan?.digest }
          : action === 'reset'
            ? { code, token: reset?.token, expires: reset?.expires }
            : { code }),
      });
      if (result.backupId) {
        Modal.success({
          title: '已重新初始化，请重新配置岗位和审批人',
          content: '加密备份编号 ' + result.backupId,
        });
      } else message.success(action === 'upgrade' ? '增量升级完成' : '已转正式运营，重新初始化已锁定');
      show(undefined);
      reload();
    } catch {
      if (action === 'reset') show(undefined);
      if (action === 'upgrade') setPlan(undefined);
    } finally {
      spin(false);
    }
  }
  return (
    <div style={{ marginBottom: 16 }}>
      <Space wrap>
        <Tag color={trial ? 'orange' : 'green'}>{trial ? '试运行' : '正式运营'}</Tag>
        <Button disabled={busy} onClick={() => run('updates')}>
          检查更新
        </Button>
        {trial && (
          <>
            <Button
              disabled={busy || !preview.settings.members}
              onClick={() => {
                type('');
                show('activate');
              }}
            >
              转为正式运营
            </Button>
            <Button danger disabled={busy} onClick={() => run('reset-preview')}>
              重新初始化
            </Button>
          </>
        )}
      </Space>
      {plan && (
        <Alert
          style={{ marginTop: 12 }}
          type={plan.blockers.length ? 'warning' : 'info'}
          showIcon
          message={
            plan.changes.length || plan.latest > preview.template
              ? '待升级至第 ' + plan.latest + ' 版'
              : plan.blockers.length
                ? '请先核对配置'
                : '标准结构已齐全，其他版本请在模板版本管理中查看'
          }
          description={
            <>
              {plan.blockers.map((x) => (
                <div key={x}>{x}</div>
              ))}
              {plan.changes.map((x) => (
                <div key={x}>{x}</div>
              ))}
              {!plan.blockers.length && (plan.changes.length > 0 || plan.latest > preview.template) && (
                <Popconfirm
                  title="确认补齐以上配置？新增权限对已有岗位成员生效。"
                  onConfirm={() => run('upgrade')}
                >
                  <Button disabled={busy} type="primary">
                    增量升级
                  </Button>
                </Popconfirm>
              )}
            </>
          }
        />
      )}

      <Modal
        open={!!dialog}
        title={(dialog === 'reset' ? '重新初始化' : '转为正式运营') + ' · ' + preview.name}
        onCancel={() => show(undefined)}
        closable={!busy}
        maskClosable={false}
        cancelButtonProps={{ disabled: busy }}
        cancelText="取消"
        confirmLoading={busy}
        okText={dialog === 'reset' ? '备份并重新初始化' : '确认转为正式运营'}
        okButtonProps={{
          danger: dialog === 'reset',
          disabled:
            !code || code !== preview.code || (dialog === 'reset' && (!reset || reset.blockers.length > 0)),
        }}
        onOk={() => dialog && run(dialog)}
      >
        {dialog === 'reset' && reset ? (
          <>
            <Alert
              type="warning"
              message="仅用于试运行。先加密备份，再归档标准台账及其中的自定义内容，重建最新模板。"
            />
            <p>
              涉及 {reset.summary.tables} 张在用表、{reset.summary.records} 条记录（含归档）、
              {reset.summary.items} 个物品、{reset.summary.documents} 张库存单据。将撤销本次开通的{' '}
              {reset.summary.grants} 项授权，清空审批与智慧办案配置。
            </p>
            <p>保留组织、岗位、员工、账号、编号规则及独立业务数据。预览有效期为 5 分钟。</p>
            {reset.changes?.map((x) => <div key={x}>{x}</div>)}
            {reset.blockers.map((x) => (
              <Alert key={x} type="error" message={x} />
            ))}
          </>
        ) : (
          <p>正式运营后只能增量升级，不能恢复试运行或重新初始化。请先完成业务验收。</p>
        )}
        <p>
          请输入分所编码 <strong>{preview.code}</strong> 确认
        </p>
        <Input
          aria-label="确认分所编码"
          disabled={busy}
          autoComplete="off"
          value={code}
          onChange={(e) => type(e.target.value)}
        />
      </Modal>
    </div>
  );
}
export function BranchPage() {
  const [info, setInfo] = useState<Info>(),
    [id, choose] = useState(''),
    [preview, set] = useState<Preview>(),
    [busy, spin] = useState(false);
  const [form] = Form.useForm();
  const [versions, showVersions] = useState(false);
  const [numbering, showNumbers] = useState(false);
  const [tick, refresh] = useState(0);
  useEffect(() => {
    let ok = true;
    get<Info>('')
      .then((r) => {
        if (ok) setInfo(r);
      })
      .catch(() => {});
    return () => {
      ok = false;
    };
  }, [tick]);
  useEffect(() => {
    let ok = true;
    if (id)
      get<Preview>('/' + id + '/preview')
        .then((p) => {
          if (ok) {
            form.resetFields();
            form.setFieldsValue(p.settings);
            set(p);
          }
        })
        .catch(() => {});
    return () => {
      ok = false;
    };
  }, [id, tick, form]);
  const save = async (mode: 'install' | 'configure') => {
    if (!preview || preview.id !== id || !info || busy) return;
    spin(true);
    try {
      const values = mode === 'configure' ? await form.validateFields() : { target: info.latest };
      await post('/' + id + '/' + mode, { ...values, confirmed: true, revision: preview.revision });
      message.success(mode === 'configure' ? '分所授权和审批规则已保存' : '已完成初始化或升级');
      refresh((v) => v + 1);
    } catch {
      /* Request and form errors are displayed in place. */
    } finally {
      spin(false);
    }
  };
  const lawyers = preview?.people.filter((p) => p.lawyer) ?? [];
  return (
    <div style={{ padding: 20, maxWidth: 1150 }}>
      <Typography.Title level={2}>分所管理</Typography.Title>
      <Space wrap>
        <Select
          aria-label="选择分所"
          placeholder="选择已建分所"
          style={{ minWidth: 270 }}
          disabled={busy}
          value={id || undefined}
          onChange={(next) => {
            set(undefined);
            choose(next);
          }}
          options={info?.branches.map((o) => ({
            value: o.id,
            label: o.name + ' · ' + (o.configured ? '已配置' : o.template ? '待配置' : '未初始化'),
          }))}
        />
        <Button disabled={busy} onClick={() => refresh((v) => v + 1)}>
          刷新配置
        </Button>
        <Button type="primary" disabled={!info || busy} onClick={() => showVersions(true)}>
          模板版本管理
        </Button>
        {versions && info && (
          <BranchTemplates
            offices={info.branches}
            current={id}
            close={() => showVersions(false)}
            refresh={() => refresh((v) => v + 1)}
          />
        )}
        <Button onClick={() => showNumbers(true)}>案件编号规则</Button>
        {numbering && (
          <CaseNumbering
            onClose={() => {
              showNumbers(false);
              refresh((v) => v + 1);
            }}
          />
        )}
        <Link to="/org/employees">员工档案</Link>
        <Link to="/analytics/branches">分所月报</Link>
      </Space>
      {info && preview && preview.id === id && (
        <Card
          style={{ marginTop: 16 }}
          title={
            preview.template ? '当前模板 · 第 ' + (preview.edition ?? preview.template) + ' 版' : '尚未初始化'
          }
        >
          {preview.structure?.rollout?.performance && (
            <Alert
              showIcon
              type="info"
              message={'本所绩效参考公式 · ' + preview.structure.rollout.performance.formula}
              description="实际结算以已保存的案件绩效规则为准。"
            />
          )}
          {preview.structure?.rollout?.payroll && <Tag color="blue">财务可下载分所工资模板</Tag>}
          {preview.mode && (
            <Maintenance
              key={id + '-' + preview.revision}
              preview={preview}
              busy={busy}
              spin={spin}
              reload={() => refresh((v) => v + 1)}
            />
          )}
          {preview.warnings.map((w) => (
            <Alert key={w} type="warning" showIcon message={w} />
          ))}
          <p>
            {preview.departments.map((d) => (
              <Tag key={d.name}>
                {d.name} · {d.exists ? '已有' : '拟新增'}
              </Tag>
            ))}
          </p>
          <p>如需选择已发布版本或批量升级，请进入「模板版本管理」。下方操作仅维护基础模板。</p>
          {preview.pending.length > 0 ? (
            <>
              <p>仅补充以下模板内容，已有同名部门与岗位核对后复用。不会复制总所员工、权限名单或业务数据。</p>
              {preview.pending.map((t) => (
                <p key={t.version}>
                  第 {t.version} 版 · {t.title}
                </p>
              ))}
              <p>{info.modules.join('、')}</p>
              {preview.template > 0 ? (
                <p>请点击“检查更新”，核对差异后增量升级。</p>
              ) : (
                <Popconfirm title="确认应用以上变更？" onConfirm={() => save('install')}>
                  <Button type="primary" loading={busy} disabled={preview.blocked}>
                    应用模板至第 {info.latest} 版
                  </Button>
                </Popconfirm>
              )}
            </>
          ) : (
            <Form layout="vertical" form={form} disabled={busy}>
              <Typography.Title level={4}>岗位授权</Typography.Title>
              <p>
                请先在员工档案中设置主职并绑定账号。调整名单会撤销此处发放的对应权限，其他途径的授权需单独核对。
              </p>
              <Row gutter={16}>
                {info.posts.map((p) => {
                  const single = ['director', 'reviewer'].includes(p.key);
                  return (
                    <Col key={p.key} xs={24} md={12}>
                      <Form.Item
                        name={['members', p.key]}
                        label={p.name + ' · ' + p.department}
                        rules={single ? [{ required: true, message: '请选择一名在职员工' }] : []}
                      >
                        <Select
                          mode="multiple"
                          maxCount={single ? 1 : undefined}
                          allowClear
                          optionFilterProp="label"
                          options={options(p.key === 'lawyer' ? lawyers : preview.people)}
                        />
                      </Form.Item>
                    </Col>
                  );
                })}
              </Row>
              {preview.structure?.rollout?.defaults && (
                <Alert
                  showIcon
                  type="info"
                  message="分所模板建议值"
                  description={
                    <Space wrap>
                      {Object.entries(preview.structure.rollout.defaults).map(([k, v]) => (
                        <Tag key={k}>
                          {
                            {
                              threshold: '总所复核起点',
                              monthlyLimit: '分所月预算',
                              personalLimit: '个人月预算',
                            }[k]
                          }{' '}
                          {v} 元
                        </Tag>
                      ))}
                      <Button onClick={() => form.setFieldsValue(preview.structure?.rollout?.defaults ?? {})}>
                        填入建议值，保存后生效
                      </Button>
                    </Space>
                  }
                />
              )}
              <Typography.Title level={4}>申领与报销</Typography.Title>
              <p>领用由行政主管审核。报销增加主任复核，达到下方金额后再交总所。留空可关闭总所复核。</p>
              <Row gutter={16}>
                <Col span={12}>
                  <Form.Item name="threshold" label="总所复核起点（元）">
                    <InputNumber min={0.01} precision={2} />
                  </Form.Item>
                </Col>
                <Col span={12}>
                  <Form.Item name="hqReviewer" label="总所复核人">
                    <Select allowClear options={options(preview.headOffice)} />
                  </Form.Item>
                </Col>
              </Row>
              <Typography.Title level={4}>智慧办案</Typography.Title>
              <Form.Item
                name={['members', 'smart']}
                label="开通律师"
                extra="仅列出在职律师。已有独立授权的律师会显示标记。"
              >
                <Select
                  mode="multiple"
                  allowClear
                  optionFilterProp="label"
                  options={options(
                    lawyers.map((p) => ({ ...p, label: p.label + (p.smart ? '（已授权）' : '') })),
                  )}
                />
              </Form.Item>
              <Button
                onClick={() =>
                  form.setFieldValue(
                    ['members', 'smart'],
                    lawyers.map((p) => p.id),
                  )
                }
              >
                选中全部在职律师（{lawyers.length}）
              </Button>
              <Form.Item
                name="libraries"
                label="可读知识库 ID"
                extra="逐个输入并回车。请核对知识库归属，办案预设仍须允许使用该库。"
              >
                <Select mode="tags" />
              </Form.Item>
              <Row gutter={16}>
                {[
                  ['monthlyLimit', '分所'],
                  ['personalLimit', '个人'],
                ].map(([n, label]) => (
                  <Col span={12} key={n}>
                    <Form.Item name={n} label={label + '月度预算（元，留空不限）'}>
                      <InputNumber min={0.01} precision={2} />
                    </Form.Item>
                  </Col>
                ))}
              </Row>
              <Form.Item
                name="confirmed"
                valuePropName="checked"
                rules={[
                  {
                    validator: (_, v) =>
                      v ? Promise.resolve() : Promise.reject(new Error('请核对授权范围')),
                  },
                ]}
              >
                <Checkbox>已核对岗位分工、现有权限、审批人及知识库范围</Checkbox>
              </Form.Item>
              <Button type="primary" loading={busy} onClick={() => save('configure')}>
                保存授权和流程
              </Button>
            </Form>
          )}
        </Card>
      )}
    </div>
  );
}
type Person = {
  id: string;
  name: string;
  amount: string;
  tasks: number;
  calls: number;
  pending: number;
  warning: boolean;
};
type Report = {
  id: string;
  name: string;
  staff: number;
  cases: number;
  cost: string;
  paid: string;
  ai?: Person & { costId?: string; digest: string; canBook: boolean; people: Person[]; generatedAt: string };
};
export function BranchReport() {
  const admin = useAuthStore((s) => s.authorization?.isSystemSuperAdmin);
  const [month, change] = useState(() => new Date(Date.now() + 28800000).toISOString().slice(0, 7)),
    [rows, set] = useState<Report[]>([]),
    [tick, refresh] = useState(0);
  const [url, link] = useState<string>(),
    [busy, spin] = useState(false);
  useEffect(() => {
    if (admin)
      get<Info>('')
        .then((i) => link(i.statementUrl))
        .catch(() => {});
  }, [admin]);
  useEffect(() => {
    let ok = true;
    if (month)
      get<Report[]>('/report?month=' + month)
        .then((r) => {
          if (ok) set(r);
        })
        .catch(() => {});
    return () => {
      ok = false;
    };
  }, [month, tick]);
  async function ingest(file: File) {
    spin(true);
    try {
      const data = JSON.parse(await file.text());
      if (data.payload?.month !== month) {
        message.error('请先选择文件对应月份');
        return;
      }
      const result = await post<{ skipped: string[]; unassigned: Person }>('/statement', data);
      message.info(
        '已导入月报，未归属或系统调用 ' +
          result.unassigned.calls +
          ' 次，跳过机构 ' +
          result.skipped.length +
          ' 个',
      );
      refresh((n) => n + 1);
    } catch (e) {
      if (e instanceof SyntaxError) message.error('请选择智慧办案导出的 JSON 月报');
    } finally {
      spin(false);
    }
  }
  async function book(r: Report) {
    spin(true);
    try {
      await post('/' + r.id + '/book', { month, digest: r.ai!.digest, confirmed: true });
      message.success('已登记财务成本');
      refresh((n) => n + 1);
    } catch {
      /* request handler */
    } finally {
      spin(false);
    }
  }
  return (
    <div style={{ padding: 20 }}>
      <Typography.Title level={2}>分所月报</Typography.Title>
      <Space wrap>
        <input
          type="month"
          disabled={busy}
          aria-label="统计月份"
          value={month}
          onChange={(e) => {
            set([]);
            change(e.target.value);
          }}
        />
        <Button onClick={() => refresh((n) => n + 1)}>刷新月报</Button>
        {admin && (
          <>
            {url && <a href={url + '?month=' + month}>下载智慧办案签名月报</a>}
            <label>
              导入签名月报{' '}
              <input
                type="file"
                accept=".json"
                disabled={busy || !month}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void ingest(f);
                }}
              />
            </label>
          </>
        )}
      </Space>
      <p>
        人数按当前主职统计。收款按本月确认且关联案件的记录统计，成本按发生月汇总已关联机构或案件的记录。金额单位为元。
      </p>
      <p>
        智慧办案按调用时所属机构汇总。月末后重新导入，待核算为零且金额大于零时，由分所财务核对入账。个人金额四舍五入，入账以机构汇总为准。
      </p>
      <Table
        rowKey="id"
        dataSource={rows}
        pagination={false}
        scroll={{ x: 860 }}
        expandable={{
          rowExpandable: (r) => !!r.ai,
          expandedRowRender: (r) => (
            <>
              月报生成于 {r.ai?.generatedAt}，共 {r.ai?.tasks} 个任务，{r.ai?.calls} 次调用
              <Table
                size="small"
                pagination={false}
                rowKey="id"
                dataSource={r.ai?.people}
                columns={[
                  { title: '账号', dataIndex: 'name' },
                  { title: '任务', dataIndex: 'tasks' },
                  { title: '调用', dataIndex: 'calls' },
                  { title: '待核算', dataIndex: 'pending' },
                  {
                    title: '费用',
                    render: (_, p) => (
                      <>
                        {p.amount} {p.warning && <Tag color="orange">已达预算 80%</Tag>}
                      </>
                    ),
                  },
                ]}
              />
            </>
          ),
        }}
        columns={[
          { title: '机构', dataIndex: 'name' },
          { title: '在职', dataIndex: 'staff' },
          { title: '新增案件', dataIndex: 'cases' },
          { title: '确认收款', dataIndex: 'paid' },
          { title: '入账成本', dataIndex: 'cost' },
          {
            title: '智慧办案',
            render: (_, r) =>
              r.ai ? (
                <>
                  {r.ai.amount} {r.ai.warning && <Tag color="orange">已达预算 80%</Tag>}
                </>
              ) : (
                '未导入'
              ),
          },
          { title: '待核算', render: (_, r) => r.ai?.pending ?? '—' },
          {
            title: '财务确认',
            render: (_, r) =>
              r.ai?.costId ? (
                '已入账'
              ) : r.ai?.canBook ? (
                <Popconfirm
                  title={'确认将 ' + r.name + ' 的 ' + r.ai.amount + ' 元计入当月成本？'}
                  onConfirm={() => book(r)}
                >
                  <Button disabled={busy}>核对入账</Button>
                </Popconfirm>
              ) : (
                '—'
              ),
          },
        ]}
      />
    </div>
  );
}
