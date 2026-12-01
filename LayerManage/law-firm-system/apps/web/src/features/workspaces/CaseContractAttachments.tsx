import { useEffect, useState } from 'react';
import { Alert, Button, Popconfirm, Space, Upload, message } from 'antd';
import AttachmentItem from './AttachmentItem';
import { errorMessage, get, post } from './api';

type FileInfo = { id: string; fileName: string; fileType?: string };
type Detail = { id: string; caseId: string; version: number; status: string; canChangeAttachments: boolean; stampedFiles: FileInfo[]; retiredFiles: FileInfo[] };
export default function CaseContractAttachments({ caseId, tableId, value, onSaved }: {
  caseId: string; tableId: string; value: unknown; onSaved(): void;
}) {
  const [detail, setDetail] = useState<Detail>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void get<Detail>('/case-seals/for-case/' + caseId).then(data => { if (active) setDetail(data); }).catch(() => undefined);
    return () => { active = false; };
  }, [caseId]);
  const current = detail?.caseId === caseId ? detail : undefined;
  const refs = (Array.isArray(value) ? value : []).filter((v): v is string => typeof v === 'string');
  const reference = (file: FileInfo) => 'case-file:' + JSON.stringify({ id: file.id, name: file.fileName, mimeType: file.fileType || 'application/octet-stream' });
  const fileId = (ref: string) => { try { return JSON.parse(ref.slice(10)).id as string; } catch { return ''; } };
  const retired = new Set(current?.retiredFiles.map(f => f.id));
  const visible = refs.filter(ref => !retired.has(fileId(ref)));
  for (const file of current?.stampedFiles ?? []) if (!visible.some(ref => fileId(ref) === file.id)) visible.push(reference(file));
  async function change(removeIds: string[], attachments: unknown[] = []) {
    if (!current) return;
    setBusy(true); setError('');
    try {
      await post('/case-seals/' + current.id + '/attachments', { version: current.version, removeIds, attachments, reason: removeIds.length ? '移除误传附件' : '补传盖章合同附件' });
      setDetail(await get<Detail>('/case-seals/for-case/' + caseId));
      onSaved(); message.success(removeIds.length ? '附件已移除，历史记录已保留' : '附件已上传');
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  return <Space orientation="vertical" style={{ width: '100%' }}>
    {visible.map(ref => {
      const id = fileId(ref);
      const managed = current?.stampedFiles.some(f => f.id === id);
      return <Space key={ref} wrap>
        <AttachmentItem tableId={tableId} id={ref} downloadUrl={managed ? `/api/v1/case-seals/${current!.id}/files/${id}` : undefined} />
        {managed && current?.canChangeAttachments && <Popconfirm title="移除此附件？" description="移除后可重新上传，原文件保留在历史记录中。" okText="移除" cancelText="取消" onConfirm={() => change([id])}>
          <Button type="link" danger size="small" disabled={busy}>移除</Button>
        </Popconfirm>}
      </Space>;
    })}
    {current?.status === 'STAMPED' && !current.stampedFiles.length && <Alert type="warning" title="当前没有盖章合同附件，请重新上传正确文件。" />}
    {current?.canChangeAttachments && <Upload showUploadList={false} disabled={busy} accept=".pdf,.doc,.docx,.png,.jpg,.jpeg" beforeUpload={async file => {
      if (file.size > 10 * 1024 * 1024) { message.error('附件最大 10 MB'); return false; }
      setBusy(true);
      try {
        const base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = () => reject(Error('文件读取失败')); reader.readAsDataURL(file);
        });
        await change([], [{ fileName: file.name, fileType: file.type || 'application/octet-stream', category: '合同附件', base64 }]);
      } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
      return false;
    }}><Button disabled={busy}>上传附件</Button></Upload>}
    {!!current?.retiredFiles.length && <details><summary>已移除附件（历史记录）</summary>{current.retiredFiles.map(file => <div key={file.id}>
      <AttachmentItem tableId={tableId} id={reference(file)} downloadUrl={`/api/v1/case-seals/${current.id}/files/${file.id}`} />
    </div>)}</details>}
    {error && <Alert type="error" title={error} action={<Button disabled={busy} onClick={() => { void get<Detail>('/case-seals/for-case/' + caseId).then(data => { setDetail(data); setError(''); }).catch(e => setError(errorMessage(e))); }}>刷新附件</Button>} />}
  </Space>;
}
