import { useEffect, useState } from 'react';
import { Alert, Button, Form, Select } from 'antd';
import { invoiceApi, type InvoiceReviewer } from '@/api/invoice';
import { requestErrorMessage } from '@/api/errors';

export default function InvoiceReviewerField() {
  const [reviewers, setReviewers] = useState<InvoiceReviewer[]>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    void invoiceApi.reviewers().then(result => {
      if (active) setReviewers(result.data);
    }).catch(reason => {
      if (active) setError(requestErrorMessage(reason));
    });
    return () => { active = false; };
  }, [attempt]);

  return (
    <>
      {error && <Alert type="error" title={error} action={<Button onClick={() => {
        setError('');
        setAttempt(value => value + 1);
      }}>重试</Button>} />}
      {reviewers?.length === 0 && <Alert type="warning" title="暂无可用的开票审核人，请联系管理员核对合伙人或审核角色配置。" />}
      <Form.Item name="reviewerId" label="开票审核人" rules={[{ required: true, message: '请选择开票审核人' }]}>
        <Select
          showSearch={{ optionFilterProp: 'label' }}
          placeholder="选择律师主任或合伙人"
          loading={reviewers === undefined && !error}
          disabled={!reviewers?.length}
          options={reviewers?.map(({ id, label }) => ({ value: id, label }))}
        />
      </Form.Item>
    </>
  );
}
