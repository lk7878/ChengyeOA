import { Card, Descriptions, Space, Typography } from 'antd';
import type { InvoiceReviewMaterials as ReviewMaterials } from '@/api/invoice';
import InvoiceFileLinks from './InvoiceFileLinks';
import { formatBusinessDate, formatMoney } from '@/utils/business-format';

export default function InvoiceReviewMaterials({ invoiceId, materials }: { invoiceId: string; materials: ReviewMaterials }) {
  return (
    <Card title={materials.attachmentsAvailable ? '送审资料' : '审批资料摘要'} style={{ marginTop: 16 }}>
      <Descriptions bordered size="small" column={{ xs: 1, sm: 2 }} items={[
        { key: 'case', label: '案件编号', children: materials.caseNo || '—' },
        { key: 'customer', label: '客户姓名', children: materials.customerName },
        { key: 'contract', label: '合同编号', children: materials.contractNo },
        { key: 'amount', label: '合同金额（元）', children: formatMoney(materials.contractAmount) },
        { key: 'submitter', label: '提交人', children: materials.submitterName || '—' },
        { key: 'date', label: materials.source === 'BACKFILLED' ? '资料补录时间' : '送审资料采集时间', children: formatBusinessDate(materials.capturedAt) },
      ]} />
      {materials.attachmentsAvailable && (
        <Space vertical size={4} style={{ marginTop: 16 }}>
          <Typography.Text strong>送审附件</Typography.Text>
          {materials.attachments.length === 0 && <Typography.Text type="secondary">暂无可查看的送审附件</Typography.Text>}
          {materials.attachments.map(file => (
            <InvoiceFileLinks key={file.id} invoiceId={invoiceId} file={file} source="review-files" />
          ))}
        </Space>
      )}
    </Card>
  );
}
