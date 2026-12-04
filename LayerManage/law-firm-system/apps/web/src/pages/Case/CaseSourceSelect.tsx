import { useEffect, useState } from 'react';
import { Alert, Button, Col, Form, Input, List, Select, Space, Switch, Tag } from 'antd';
import { requestErrorMessage } from '@/api/errors';
import Modal from '@/components/DraggableModal';
import { get, patch, post } from '@/features/workspaces/api';

type Source = { name: string; enabled: boolean; version: number };
type SourcePolicy = { requiredForNewCases: boolean; version: number };
type Directory = { items: Source[]; canManage: boolean; policy: SourcePolicy };

/** Business dictionary only: selecting a source never changes ownership or grants. */
export default function CaseSourceSelect({ label = '案件来源', creating = false, disabled, unavailable, masked, worksheetRequired }: {
  label?: string; creating?: boolean; disabled?: boolean; unavailable?: boolean; masked?: boolean; worksheetRequired?: boolean;
}) {
  const [directory, setDirectory] = useState<Directory>();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  async function refresh() {
    setLoading(true);
    try { setDirectory(await get<Directory>('/case-sources')); setError(''); }
    catch (e) { setError(requestErrorMessage(e, '案件来源加载失败，请重试')); }
    finally { setLoading(false); }
  }
  useEffect(() => {
    let active = true;
    void get<Directory>('/case-sources').then(data => { if (active) setDirectory(data); })
      .catch(e => { if (active) setError(requestErrorMessage(e, '案件来源加载失败，请重试')); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  async function save(input: { name: string; enabled?: boolean; version?: number }) {
    setSaving(true);
    try { await post('/case-sources', input); setName(''); await refresh(); }
    catch (e) { setError(requestErrorMessage(e, '案件来源未保存，请重试')); }
    finally { setSaving(false); }
  }
  const policy = directory?.policy;
  async function savePolicy(requiredForNewCases: boolean) {
    if (!policy || saving) return;
    setSaving(true);
    try {
      const saved = await patch<SourcePolicy>('/case-sources/policy', { requiredForNewCases, version: policy.version });
      setDirectory(current => current && { ...current, policy: saved });
      setError('');
    } catch (e) {
      setError(requestErrorMessage(e, '必选规则未保存，请重试'));
    } finally {
      setSaving(false);
    }
  }
  const enabled = directory?.items.filter(source => source.enabled) ?? [];
  const required = creating && (policy?.requiredForNewCases || worksheetRequired);
  const errors = error ? <Alert type="error" title={error} action={<Button onClick={() => void refresh()}>重试</Button>} /> : null;
  if (unavailable || masked || disabled && required) {
    const showWarning = creating && (required || error);
    if (!masked && !showWarning) return null;
    return <Col xs={24} md={12}>
      {masked && <Form.Item label={label}><Input disabled value="******" aria-label={label} /></Form.Item>}
      {showWarning && (errors ?? <Alert type="error" showIcon title="新建案件必须选择来源，请联系管理员开放当前工作表的案件来源字段。" />)}
    </Col>;
  }
  return <Col xs={24} md={12}>
    <Form.Item name={['intakeData', 'caseSource']} label={label}
      rules={required ? [{ required: true, message: '请选择案件来源' }] : undefined}
      extra={!open && error ? errors : directory?.canManage
        ? <Button type="link" size="small" onClick={() => setOpen(true)}>管理来源</Button> : undefined}>
      <Select aria-label={label} disabled={disabled} loading={loading} showSearch optionFilterProp="label" allowClear
        placeholder="选择案件来源" options={enabled.map(s => ({ value: s.name, label: s.name }))} />
    </Form.Item>
    <Modal title="案件来源管理" open={open} onCancel={() => setOpen(false)} footer={null}>
      <Space>
        <Switch aria-label="新建案件必须选择来源" checked={policy?.requiredForNewCases ?? false}
          disabled={!policy || loading || !policy.requiredForNewCases && !enabled.length}
          loading={saving} onChange={value => void savePolicy(value)} />
        <span>新建案件必须选择来源</span>
      </Space>
      <p>此规则适用于所有人工新建案件入口。历史案件可继续编辑，停用的来源仍会回显。</p>
      {!enabled.length && !loading && <Alert type="info" title="启用必选规则前，请先启用至少一个来源。" />}
      {errors}
      <Space.Compact style={{ width: '100%', marginBottom: 16 }}>
        <Input aria-label="新增来源名称" placeholder="新增来源名称" maxLength={100} value={name} onChange={e => setName(e.target.value)} />
        <Button type="primary" loading={saving} disabled={!name.trim() || loading} onClick={() => void save({ name })}>新增来源</Button>
        <Button disabled={saving} onClick={() => void refresh()}>刷新</Button>
      </Space.Compact>
      <List loading={loading} dataSource={directory?.items ?? []} renderItem={item => <List.Item actions={[
        <Button key="status" disabled={saving || !!policy?.requiredForNewCases && item.enabled && enabled.length === 1}
          title={policy?.requiredForNewCases && item.enabled && enabled.length === 1 ? '必选规则开启时至少要保留一个启用的来源' : undefined}
          onClick={() => void save({ name: item.name, enabled: !item.enabled, version: item.version })}>
          {item.enabled ? '停用' : '恢复'}
        </Button>,
      ]}>{item.name} <Tag>{item.enabled ? '启用' : '已停用'}</Tag></List.Item>} />
    </Modal>
  </Col>;
}
