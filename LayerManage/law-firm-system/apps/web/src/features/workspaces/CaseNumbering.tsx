import { useEffect, useState } from 'react';
import { Alert, Button, DatePicker, Form, Input, InputNumber, Select, Space, Spin, Typography } from 'antd';
import dayjs from 'dayjs';
import Modal from '@/components/DraggableModal';
import { get, post, errorMessage } from './api';
type Branch = { organizationId: string; code: string };
type Rule = { version: number; prefix: string; digits: number; effectiveAt: string; branches: Branch[] };
type Data = { rules: Rule[]; organizations: { id: string; name: string; type: string }[]; counters: { organizationId: string; year: number; lastSerial: number }[]; year: number };
export function CaseNumbering({ onClose }: { onClose: () => void }) {
  const [data, setData] = useState<Data>(), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [form] = Form.useForm();
  const values = Form.useWatch([], form);
  useEffect(() => {
    let active = true;
    get<Data>('/case-numbering').then(d => {
      if (!active) return;
      setData(d);
      const rule = d.rules[0];
      form.setFieldsValue({ prefix: rule?.prefix ?? 'CY', digits: rule?.digits ?? 6,
        effectiveAt: rule && dayjs(rule.effectiveAt).isAfter(dayjs()) ? dayjs(rule.effectiveAt) : dayjs(), branches: rule?.branches ?? [] });
    }).catch(e => { if (active) setError(errorMessage(e)); });
    return () => { active = false; };
  }, [form]);
  const save = async () => {
    const v = await form.validateFields(); setBusy(true); setError('');
    try { await post('/case-numbering', { ...v, version: data?.rules[0]?.version ?? 0, effectiveAt: v.effectiveAt.toISOString() }); onClose(); }
    catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  const previewYear = values?.effectiveAt ? Number(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(values.effectiveAt.toDate())) : data?.year;
  return <Modal open title="案件编号规则" width={760} onCancel={() => { if (!busy) onClose(); }} onOk={() => void save()} confirmLoading={busy} okButtonProps={{ disabled: !data }} okText="保存规则" cancelText="取消">
    {error && <Alert type="error" title={error} />}
    {!data ? <Spin /> : <Form form={form} layout="vertical">
      <Alert type="info" title="所有案件表共用此规则；只影响生效后的新案件。历史编号和合同编号保留。" style={{ marginBottom: 16 }} />
      <Space align="start"><Form.Item name="prefix" label="固定前缀" rules={[{ required: true }, { pattern: /^[A-Z][A-Z0-9]{0,11}$/, message: '使用大写字母和数字，以字母开头' }]}><Input maxLength={12} /></Form.Item>
        <Form.Item name="digits" label="流水位数" rules={[{ required: true }]}><InputNumber min={4} max={9} precision={0} /></Form.Item>
        <Form.Item name="effectiveAt" label="生效时间" rules={[{ required: true }]}><DatePicker showTime /></Form.Item></Space>
      <Typography.Paragraph type="secondary">首次成功保存即发号；按北京时间四位年份，每所每年从 1 开始。变更规则延续已发流水，旧号不回收。</Typography.Paragraph>
      <Form.List name="branches">{(fields, { add, remove }) => <>
        {fields.map(field => <Space key={field.key} align="start" wrap>
          <Form.Item name={[field.name, 'organizationId']} label="总分所" rules={[{ required: true }]}><Select style={{ width: 310 }} showSearch optionFilterProp="label" options={data.organizations.map(o => ({ value: o.id, label: o.name + (o.type === 'DEPARTMENT' ? '（组织部门）' : '') }))} /></Form.Item>
          <Form.Item name={[field.name, 'code']} label="编号所代码" rules={[{ required: true }, { pattern: /^[A-Z][A-Z0-9]{0,15}$/, message: '使用大写字母和数字' }]}><Input style={{ width: 130 }} maxLength={16} /></Form.Item>
          <Button style={{ marginTop: 30 }} onClick={() => remove(field.name)}>移除配置</Button>
        </Space>)}
        <Button onClick={() => add()}>添加所属所</Button>
      </>}</Form.List>
      <Typography.Paragraph style={{ marginTop: 16 }}>编号预览（实际以保存案件时发号为准）：</Typography.Paragraph>
      {(values?.branches ?? []).map((b: Branch, i: number) => <div key={i}>{data.organizations.find(o => o.id === b?.organizationId)?.name ?? '请选择所属所'}：{values?.prefix}-{b?.code || '所代码'}-{previewYear}-{String((previewYear === data.year ? data.counters.find(c => c.organizationId === b?.organizationId)?.lastSerial ?? 0 : 0) + 1).padStart(values?.digits ?? 6, '0')}</div>)}
      {data.rules.length > 0 && <Typography.Paragraph type="secondary" style={{ marginTop: 16 }}>当前最新规则版本：{data.rules[0].version}；生效时间：{dayjs(data.rules[0].effectiveAt).format('YYYY-MM-DD HH:mm:ss')}。保存后新增版本，已有发号记录保留。</Typography.Paragraph>}
    </Form>}
  </Modal>;
}
