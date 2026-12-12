import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Space, Spin } from 'antd';
import FilePreviewButton from '@/features/files/FilePreviewButton';
import { authenticatedFetch, errorMessage, post } from '@/features/workspaces/api';

export type CalendarAttachment = { id: string; name: string; size: number; mimeType: string };
const fileUrl = (id: string) => '/api/v1/calendar/files/' + encodeURIComponent(id);
const limit = 10 * 1024 * 1024;
export function CalendarAttachmentList({ files, onRemove, disabled = false }: {
  files: CalendarAttachment[]; onRemove?: (id: string) => void; disabled?: boolean;
}) {
  const [error, setError] = useState(''), [downloading, setDownloading] = useState('');
  async function download(file: CalendarAttachment) {
    setError(''); setDownloading(file.id);
    try {
      const response = await authenticatedFetch(fileUrl(file.id));
      if (!response.ok) throw new Error([401, 403, 404].includes(response.status)
        ? '附件不存在或你已没有访问权限。' : '附件下载失败，请重试。');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a'); link.href = url; link.download = file.name;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setError(e instanceof Error ? e.message : '附件下载失败'); }
    finally { setDownloading(''); }
  }
  return <div>
    {error && <Alert type="error" title={error} />}
    {files.map(file => <div key={file.id} style={{ marginBottom: 8, overflowWrap: 'anywhere' }}>
      <span>{file.name}（{(file.size / 1024 / 1024).toFixed(2)} MB）</span>
      <Space wrap>
        <FilePreviewButton url={fileUrl(file.id)} name={file.name} link disabled={disabled} />
        <Button type="link" disabled={disabled || !!downloading} loading={downloading === file.id} onClick={() => void download(file)}>下载</Button>
        {onRemove && <Button type="link" danger disabled={disabled} onClick={() => onRemove(file.id)} aria-label={'移除附件 ' + file.name}>移除</Button>}
      </Space>
    </div>)}
  </div>;
}

function readBase64(file: File, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => { reader.abort(); reject(new Error('上传已取消')); };
    signal.addEventListener('abort', abort, { once: true });
    reader.onloadend = () => signal.removeEventListener('abort', abort);
    reader.onerror = () => reject(new Error('无法读取附件，请重新选择。'));
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    if (signal.aborted) abort(); else reader.readAsDataURL(file);
  });
}

export default function CalendarAttachmentEditor({ files, onChange, onBusy, disabled }: {
  files: CalendarAttachment[]; onChange: (files: CalendarAttachment[]) => void; onBusy: (busy: boolean) => void; disabled: boolean;
}) {
  const input = useRef<HTMLInputElement>(null), active = useRef<AbortController | null>(null);
  const [uploading, setUploading] = useState(false), [error, setError] = useState('');
  const busyCallback = useRef(onBusy); busyCallback.current = onBusy;
  useEffect(() => () => { active.current?.abort(); active.current = null; busyCallback.current(false); }, []);
  async function upload(selected: File[]) {
    if (!selected.length || active.current || disabled) return;
    setError('');
    if (files.length + selected.length > 20 || files.reduce((n, f) => n + f.size, 0) + selected.reduce((n, f) => n + f.size, 0) > 100 * 1024 * 1024) {
      setError('每个日程最多 20 个附件，总大小不超过 100 MB。'); return;
    }
    if (selected.some(file => !file.size || file.size > limit || !/\.(png|jpe?g|webp|pdf|docx|xlsx)$/i.test(file.name))) {
      setError('请选择图片、PDF、Word（.docx）或 Excel（.xlsx），单个文件不超过 10 MB，且不能为空。'); return;
    }
    const controller = new AbortController(); active.current = controller;
    setUploading(true); onBusy(true);
    const next = [...files];
    try {
      for (const file of selected) {
        const content = await readBase64(file, controller.signal);
        if (controller.signal.aborted) break;
        const uploaded = await post<CalendarAttachment>('/calendar/files', { name: file.name, content }, crypto.randomUUID(), 120000, controller.signal);
        if (controller.signal.aborted) break;
        next.push(uploaded); onChange([...next]);
      }
    } catch (e) {
      if (active.current === controller && !controller.signal.aborted) setError(errorMessage(e));
    } finally {
      if (active.current === controller) { active.current = null; setUploading(false); onBusy(false); }
    }
  }
  return <div>
    <p>支持图片、PDF、Word（.docx）、Excel（.xlsx）；单个不超过 10 MB，最多 20 个，总大小不超过 100 MB。</p>
    <p>保存日程后，附件按可见范围共享；全体成员可见的日程，其附件也对全体成员可见。</p>
    {error && <Alert type="error" title={error} />}
    <CalendarAttachmentList files={files} disabled={disabled || uploading} onRemove={id => onChange(files.filter(file => file.id !== id))} />
    <input ref={input} type="file" multiple aria-label="选择日程附件" style={{ display: 'none' }} accept=".png,.jpg,.jpeg,.webp,.pdf,.docx,.xlsx"
      disabled={disabled || uploading} onChange={e => { const selected = Array.from(e.target.files || []); e.target.value = ''; void upload(selected); }} />
    <Space wrap>
      <Button disabled={disabled || uploading || files.length >= 20} onClick={() => input.current?.click()}>上传附件</Button>
      {uploading && <><Spin size="small" /><span>正在上传附件…</span><Button onClick={() => active.current?.abort()}>取消上传</Button></>}
    </Space>
  </div>;
}
