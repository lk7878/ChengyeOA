import { Button, Space, message } from 'antd';
import { downloadBlob } from '@/api/approval-materials';
import type { InvoiceFile } from '@/api/invoice';
import { inPreviewFrame } from '@/features/authorization/preview-frame';
import FilePreviewButton from '@/features/files/FilePreviewButton';
import { authenticatedFetch } from '@/features/workspaces/api';

export default function InvoiceFileLinks({ invoiceId, file, source }: {
  invoiceId: string;
  file: InvoiceFile;
  source: 'review-files' | 'issued-files';
}) {
  const url = `/api/v1/invoices/${encodeURIComponent(invoiceId)}/${source}/${encodeURIComponent(file.id)}`;
  async function download() {
    try {
      const response = await authenticatedFetch(url);
      if (!response.ok) throw new Error('unavailable');
      downloadBlob(await response.blob(), file.fileName);
    } catch {
      message.error('附件已不可访问，请刷新发票详情。');
    }
  }
  return (
    <Space wrap>
      <FilePreviewButton link url={url} name={file.fileName}>{file.fileName}</FilePreviewButton>
      <Button size="small" type="link" disabled={inPreviewFrame} onClick={() => void download()}>下载</Button>
    </Space>
  );
}
