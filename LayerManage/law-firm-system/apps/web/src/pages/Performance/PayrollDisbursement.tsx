import { useState } from 'react';
import { Alert, Button, Checkbox, Descriptions, Form, Input, Space, Upload, message } from 'antd';
import Modal from '@/components/DraggableModal';
import { integrationApi, type PayrollBatch, type PayrollDisbursement } from '@/api/business-integration';
import { approvalMaterialsApi, decodeAttachment, downloadBlob } from '@/api/approval-materials';
import { requestErrorMessage, showRequestError } from '@/api/errors';

const paymentDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

export function disbursementCounts(batch: PayrollBatch) {
  const summary = batch.paymentSummary;
  const total = (summary?.settlements ?? 0) + (summary?.adjustments ?? 0) + (summary?.bonuses ?? 0);
  const registered = (summary?.settled ?? 0) + (summary?.adjusted ?? 0) + (summary?.bonusesPaid ?? 0);
  return { total, registered, remaining: total - registered, proofOnly: total > 0 && registered === total };
}

export function RegisterPayrollDisbursement({ batch, close, saved }: {
  batch: PayrollBatch; close: () => void; saved: () => void;
}) {
  const [file, setFile] = useState<File>();
  const [attachmentId, setAttachmentId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { remaining, registered, proofOnly } = disbursementCounts(batch);
  const title = proofOnly ? '补录发放凭证' : '整批登记发放';

  return <Modal open title={title} footer={null} closable={!busy} onCancel={() => { if (!busy) close(); }}>
    <p>{batch.title} · {batch.period}</p>
    <p>关联结算、调整及人事奖金已登记 {registered} 条，待登记 {remaining} 条。</p>
    <p>{proofOnly ? '本次仅保存批次发放日期和凭证，保留原逐笔登记记录。' : '请确认整批已实际付款。提交后，将同步更新本批次待登记的结算单、调整记录与人事奖金。'}</p>
    {error && <Alert type="error" showIcon title={error} />}
    <Form layout="vertical" onFinish={async (values: { paidOn: string; confirmedPaid: boolean }) => {
      if (!file || busy) return;
      setBusy(true);
      setError('');
      try {
        const id = attachmentId ?? (await approvalMaterialsApi.upload(file)).data.id;
        setAttachmentId(id);
        await integrationApi.registerPayrollDisbursement(batch.id, { ...values, version: batch.version, attachmentId: id });
        message.success(proofOnly ? '发放凭证已补录' : '已登记整批发放');
        saved();
      } catch (cause) {
        setError(requestErrorMessage(cause));
      } finally {
        setBusy(false);
      }
    }}>
      <Form.Item label="实际发放日期" name="paidOn" rules={[{ required: true, message: '请选择实际发放日期' }]}>
        <Input type="date" max={paymentDate.format(new Date())} />
      </Form.Item>
      <Form.Item label="发放凭证" required>
        <Space wrap>
          <Upload accept=".pdf,.png,.jpg,.jpeg,.webp,.xlsx,.docx" maxCount={1} showUploadList={false} disabled={busy}
            beforeUpload={selected => {
              if (!selected.size || selected.size > 10 * 1024 * 1024) {
                setError('请选择不超过 10 MB 的发放凭证');
                return false;
              }
              setError('');
              setFile(selected);
              setAttachmentId(undefined);
              return false;
            }}>
            <Button disabled={busy}>选择发放凭证</Button>
          </Upload>
          {file && <span>{file.name}</span>}
        </Space>
      </Form.Item>
      <Form.Item name="confirmedPaid" valuePropName="checked" rules={[{
        validator: (_, value) => value === true ? Promise.resolve() : Promise.reject(new Error('请确认整批已实际付款')),
      }]}>
        <Checkbox>已核对付款凭证，确认整批已实际付款</Checkbox>
      </Form.Item>
      <Space>
        <Button type="primary" htmlType="submit" loading={busy} disabled={!file}>{proofOnly ? '保存凭证' : '确认登记发放'}</Button>
        <Button onClick={close} disabled={busy}>取消</Button>
      </Space>
    </Form>
  </Modal>;
}

export function PayrollDisbursementProof({ record, close }: { record: PayrollDisbursement; close: () => void }) {
  const [busy, setBusy] = useState(false);
  return <Modal open title="发放凭证" onCancel={close} footer={<Button onClick={close}>关闭</Button>}>
    <Descriptions column={1}>
      <Descriptions.Item label="实际发放日期">{record.paidOn.slice(0, 10)}</Descriptions.Item>
      {record.registeredByName && <Descriptions.Item label="登记人">{record.registeredByName}</Descriptions.Item>}
      <Descriptions.Item label="登记时间">{new Date(record.registeredAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</Descriptions.Item>
      <Descriptions.Item label="发放凭证">
        <Button type="link" loading={busy} onClick={async () => {
          setBusy(true);
          try {
            const response = await approvalMaterialsApi.download(record.attachment.id);
            const file = response.data;
            downloadBlob(new Blob([decodeAttachment(file.base64)], { type: file.mimeType }), file.fileName);
          } catch (cause) {
            showRequestError(cause, '发放凭证下载失败');
          } finally {
            setBusy(false);
          }
        }}>{record.attachment.fileName}</Button>
      </Descriptions.Item>
    </Descriptions>
  </Modal>;
}
