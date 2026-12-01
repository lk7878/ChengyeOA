export const caseRefundPlaceholderReason = '售后转退费，待补充退款信息';

export const caseRefundRequiredFields = {
  amount: '申请退款金额（大于 0）',
  content: '退案事由',
  recipientName: '退款人姓名',
  recipientBank: '退款人开户行',
  recipientAccount: '退款人银行账号',
};

export const caseRefundSupplementFields = [
  'amount', 'content', 'recipientName', 'recipientBank', 'recipientAccount', 'bankCardFiles',
  'lawyerWork', 'lawyerWorkFiles', 'interview', 'interviewFiles', 'interviewer', 'departmentInterview',
  'terminationFiles', 'remark',
];

export function caseRefundMissingFields(fields: { id: string; options: unknown }[], values: Record<string, unknown>) {
  return Object.entries(caseRefundRequiredFields).filter(([key]) => {
    const field = fields.find(f => (f.options as { lifecycleKey?: string } | null)?.lifecycleKey === key);
    const value = field ? values[field.id] : undefined;
    const text = String(value ?? '').trim();
    if (key === 'amount') return !/^\d{1,16}(\.\d{1,2})?$/.test(text) || Number(text) <= 0;
    return typeof value !== 'string' || !text || key === 'content' && text === caseRefundPlaceholderReason;
  }).map(([, label]) => label);
}
