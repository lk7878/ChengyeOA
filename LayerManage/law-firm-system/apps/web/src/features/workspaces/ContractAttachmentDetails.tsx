import { useState } from 'react';
import { Button, List } from 'antd';
import Modal from '@/components/DraggableModal';
import AttachmentItem from './AttachmentItem';

export default function ContractAttachmentDetails({
  tableId, rowId, fieldId, label, files, height, onEdit,
}: {
  tableId: string;
  rowId: string;
  fieldId: string;
  label: string;
  files: string[];
  height: number;
  onEdit?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="workspace-cell" style={{ minHeight: height, color: '#1677ff', cursor: 'pointer' }}
      data-record-id={rowId} data-field-id={fieldId}
      title={label + ' · ' + files.length + ' 份文件'}
      onClick={() => setOpen(true)}>{files.length} 份文件 · 查看明细</button>
    <Modal title={label + ' · 附件明细'} open={open} onCancel={() => setOpen(false)} destroyOnHidden
      footer={onEdit ? <Button onClick={() => { setOpen(false); onEdit(); }}>编辑附件</Button> : null}>
      <List dataSource={files} renderItem={id => (
        <List.Item key={id}><AttachmentItem id={id} tableId={tableId} /></List.Item>
      )} />
    </Modal>
  </>;
}
