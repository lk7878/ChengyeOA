import { useState } from 'react';
import { Alert, Button, Drawer, Form, Space } from 'antd';
import FieldInput from '@/features/workspaces/FieldInput';
import { errorMessage, post } from '@/features/workspaces/api';
import { changedValues } from '@/features/workspaces/editing';
import type { RecordRow, TableDetail } from '@/features/workspaces/types';
import { caseRefundRequiredFields, caseRefundSupplementFields } from '../../../../../server/app/domain/workflow/case-refund-fields';

export default function RefundRelationEditor({ schema, row, onClose, onSaved, amendment }: {
  schema: TableDetail;
  row: RecordRow;
  onClose: () => void;
  onSaved: () => void;
  amendment?: { values: Record<string, unknown>; onChange: (changes: Record<string, unknown>) => void };
}) {
  const [values, setValues] = useState({ ...row.values, ...amendment?.values });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const title = amendment ? '填写拟更正资料' : '补录退费资料';
  const allowed = amendment ? Object.keys(caseRefundRequiredFields) : caseRefundSupplementFields;
  const fields = schema.fields.filter(field => field.writable && !field.options.worksheetMasked &&
    !row.readonlyFields?.includes(field.id) && allowed.includes(field.options.lifecycleKey ?? ''));
  async function save() {
    const changes = changedValues(row.values, Object.fromEntries(fields.map(field => [field.id, values[field.id]])));
    if (amendment) { amendment.onChange(changes); onClose(); return; }
    if (!Object.keys(changes).length) { onClose(); return; }
    setSaving(true);
    setError('');
    try {
      await post(`/tables/${schema.table.id}/records/${encodeURIComponent(row.id)}/update`, {
        values: changes, schemaVersion: schema.table.schemaVersion, version: row.version,
      });
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <Drawer open aria-label={title} title={title} size="large" onClose={saving ? undefined : onClose} mask={{ closable: false }}
      extra={<Space><Button disabled={saving} onClick={onClose}>取消</Button>
        <Button type="primary" loading={saving} onClick={() => void save()}>{amendment ? '确认拟更正资料' : '保存退费资料'}</Button></Space>}>
      {error && <Alert type="error" title={error} />}
      <Form layout="vertical" disabled={saving}>
        {fields.map(field => (
          <Form.Item key={field.id} label={field.name}>
            <FieldInput field={field} tableId={schema.table.id} value={values[field.id]} disabled={saving}
              directory={{ employees: [], teams: [], organizations: [], users: [] }}
              onChange={value => setValues(previous => ({ ...previous, [field.id]: value }))} />
          </Form.Item>
        ))}
      </Form>
    </Drawer>
  );
}
