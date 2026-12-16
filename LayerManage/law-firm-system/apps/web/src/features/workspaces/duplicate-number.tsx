import { Input, Modal, message } from 'antd';

export interface DuplicateWarning {
  message: string;
  token: string;
  row?: number;
  cases?: { id: string; caseNo: string }[];
}

export function confirmDuplicate(warning: DuplicateWarning) {
  return new Promise<string | undefined>(resolve => {
    let reason = '';
    Modal.confirm({
      title: (warning.row ? '第 ' + warning.row + ' 行 · ' : '') + '合同编号重复',
      content: <>
        <p>{warning.message} 取消可返回修改。确需重号，请填写核对原因，系统将留痕。</p>
        {warning.cases?.map(item => <p key={item.id}>
          <a href={'/cases/' + encodeURIComponent(item.id)} target="_blank" rel="noreferrer">查看案件 {item.caseNo}</a>
        </p>)}
        <Input.TextArea aria-label="重号原因" placeholder="填写重号原因" maxLength={300} rows={3}
          onChange={e => { reason = e.target.value.trim(); }} />
      </>,
      okText: '确认重号并保存', cancelText: '返回修改',
      onOk: async () => {
        if (!reason) { message.warning('请填写重号原因'); throw new Error('需要重号原因'); }
        resolve(reason);
      },
      onCancel: () => resolve(undefined),
    });
  });
}
