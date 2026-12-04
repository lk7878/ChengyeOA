import RegistrationRecallAction, { type RecallInfo } from './RegistrationRecallAction';
import { useState } from 'react';
import { Alert, Button, Input, List, Select, Space, Spin, Tag, Typography } from 'antd';
import { useNavigate } from 'react-router';
import Modal from '@/components/DraggableModal';
import { get, post } from './api';
import { requestErrorMessage as errorMessage } from '@/api/errors';
interface Detail {
  recall?: RecallInfo | null;
  caseNo: string; title: string; version: number; canSubmit: boolean;
  signing?:string|null;
  contractAmount: string | null;
  needsNumber: boolean; numberingOptions: {value:string;label:string}[]; sealReviewers: {id:string;label:string}[];
  reviewers: { id: string; label: string }[];
  history: { id: string; status: string; createdAt: string; workflowInstanceId: string | null }[];
}
const labels: Record<string, string> = { PENDING: '待审批', APPROVED: '已通过', REJECTED: '已退回', WITHDRAWN: '已撤回', REVOKED: '已撤销通过' };
export default function CaseRegistration({ tableId, caseId, disabled, onChanged }: {
  tableId: string; caseId: string; disabled?: boolean; onChanged(): void;
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<Detail>(), [reviewer, setReviewer] = useState<string>();
  const [contractRequired, setContractRequired] = useState<boolean>();
  const [zeroAmountReason, setZeroAmountReason] = useState('');
  const [numberCode,setNumberCode] = useState<string>();
  const [sealReviewer,setSealReviewer] = useState<string>();
  const [error, setError] = useState('');
  const [resubmitting, setResubmitting] = useState(false);
  const revoked = detail?.history[0]?.status === 'REVOKED';
  const showSubmitForm = !!detail?.canSubmit && (!revoked || resubmitting);
  const zeroAmount = detail?.contractAmount === '0.00';
  const contractIncomplete = contractRequired &&
    (!sealReviewer || (detail?.needsNumber && !numberCode) || !detail?.contractAmount || (zeroAmount && !zeroAmountReason.trim()));
  const url = `/tables/${tableId}/records/${caseId}/case-registration`;
  async function load() {
    setBusy(true); setError(''); setDetail(undefined); setReviewer(undefined); setResubmitting(false); setZeroAmountReason('');
    try {
      const data = await get<Detail>(url);
      setDetail(data); setContractRequired(data.signing ? data.signing === '需要签署' : data.needsNumber ? undefined : true); setNumberCode(undefined); setSealReviewer(data.sealReviewers.length === 1 ? data.sealReviewers[0].id : undefined);
      if (data.reviewers.length === 1) setReviewer(data.reviewers[0].id);
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  async function submit() {
    if (!showSubmitForm || !detail || !reviewer || contractRequired===undefined || contractIncomplete) return;
    setBusy(true); setError('');
    try {
      const result = await post<{ workflowInstanceId: string }>(url, { version: detail.version, reviewerId: reviewer, contractRequired,
        ...(contractRequired ? { sealReviewerId: sealReviewer, ...(detail.needsNumber ? { numberCode } : {}),
          ...(zeroAmount ? { zeroAmountReason: zeroAmountReason.trim() } : {}) } : {}),
      });
      onChanged(); setOpen(false);
      navigate(`/approvals?instance=${result.workflowInstanceId}`);
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  return <>
    <Button size="small" disabled={disabled} onClick={() => { setOpen(true); void load(); }}>登记审批</Button>
    <Modal title="案件登记审批" open={open} onCancel={() => !busy && setOpen(false)} footer={<Space>
      <Button disabled={busy} onClick={() => setOpen(false)}>关闭</Button>
      {showSubmitForm && <Button type="primary" loading={busy} disabled={!detail?.canSubmit || !reviewer || contractRequired===undefined || contractIncomplete} onClick={() => void submit()}>确认提交案件管理员</Button>}
    </Space>}>
      {error && <Alert type="error" showIcon title={error} />}
      <Spin spinning={busy}>
        {detail && <>
          <Typography.Paragraph strong>{detail.caseNo} · {detail.title}</Typography.Paragraph>
          {revoked && <Alert type="info" showIcon title="登记审批已撤销，案件已退回修改" description="撤销已完成，无需再选择案件管理员。修改并保存案件后，再重新提交登记；新申请仍需由提交人以外的案件管理员审核。" />}
          {revoked && detail.canSubmit && !resubmitting && <Button onClick={() => setResubmitting(true)}>重新提交登记</Button>}
          {detail.recall && <Typography.Paragraph>你可以直接撤销本次已通过的登记审批，填写撤销原因即可，无需选择其他案件管理员。</Typography.Paragraph>}
          {showSubmitForm ? <>
            <Typography.Paragraph>提交当前已保存的登记信息，审批通过后受理案件。无需签署合同的直接转财务；需要签署的由案件管理员核对合同和金额，审批通过后自动发起用章并转财务。审批期间不能修改，退回或撤回后可修改并重新提交。</Typography.Paragraph>
            <label htmlFor={`case-reviewer-${caseId}`}>案件管理员</label>
            <Select id={`case-reviewer-${caseId}`} aria-label="案件管理员" style={{ width: '100%' }} value={reviewer} onChange={setReviewer} options={detail.reviewers.map(u => ({ value: u.id, label: u.label }))} placeholder="选择案件管理员" />
            <label>是否需要签署合同</label><Select aria-label="是否需要签署合同" style={{width:'100%'}} disabled={!!detail.signing || !detail.needsNumber} value={contractRequired===undefined?undefined:contractRequired?'需要签署':'无需签署'} onChange={v=>setContractRequired(v==='需要签署')} options={[{value:'需要签署'},{value:'无需签署'}]} />
            {contractRequired && <>
            {detail.contractAmount
              ? <Typography.Paragraph>提交审核的合同金额 {detail.contractAmount} 元</Typography.Paragraph>
              : <Alert type="warning" showIcon title="请先在案件管理表填写并保存约定收费金额" />}
            {zeroAmount && <label>零元合同说明
              <Input.TextArea value={zeroAmountReason} onChange={e => setZeroAmountReason(e.target.value)} maxLength={300} />
            </label>}
            {detail.needsNumber && <><label>合同编号类别</label><Select aria-label="合同编号类别" style={{width:'100%'}} value={numberCode} onChange={setNumberCode} options={detail.numberingOptions} placeholder="选择合同编号类别" /></>}
            <label>印章管理员</label><Select aria-label="印章管理员" style={{width:'100%'}} showSearch optionFilterProp="label" value={sealReviewer} onChange={setSealReviewer} options={detail.sealReviewers.map(u=>({value:u.id,label:u.label}))} placeholder="选择核对编号及盖章的人员" />
            {!detail.sealReviewers.length && <Alert type="warning" title="暂无印章管理员，请联系超级管理员授予案件合同编号核对与盖章权限。" />}
            </>}
            {!detail.reviewers.length && <Alert type="warning" title={revoked ? "暂无其他可用案件管理员。重新提交不能由提交人本人审核，可由原提交人重新提交，或联系超级管理员配置其他审核人员。" : "暂无其他可用案件管理员。提交人不能审核自己的申请，请联系超级管理员配置审核人员。"} />}
          </> : !revoked && !detail.recall && <Typography.Paragraph type="secondary">当前案件已提交审批、已受理，或你没有登记提交权限。可查看已有审批记录。</Typography.Paragraph>}
          <RegistrationRecallAction info={detail.recall} onChanged={async () => { onChanged(); await load(); }} />
          <List dataSource={detail.history} locale={{ emptyText: '暂无登记审批记录' }} renderItem={item => <List.Item actions={item.workflowInstanceId ? [<Button key="open" type="link" onClick={() => navigate(`/approvals?instance=${item.workflowInstanceId}`)}>查看审批</Button>] : []}>
            <Space><Tag>{labels[item.status] || item.status}</Tag><span>{new Date(item.createdAt).toLocaleString()}</span></Space>
          </List.Item>} />
        </>}
      </Spin>
    </Modal>
  </>;
}
