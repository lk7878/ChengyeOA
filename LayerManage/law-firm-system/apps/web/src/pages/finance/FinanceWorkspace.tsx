import CaseFinanceTasks from './CaseFinanceTasks';
import { useEffect, useState } from 'react';
import { Alert, Button, Input, Space, Spin } from 'antd';
import { Link, useSearchParams } from 'react-router';
import { useAuthStore } from '@/stores/authStore';
import { caseApi } from '@/api/business';
import { requestErrorMessage } from '@/api/errors';
import type { Case } from '@/types';
import BusinessWorkspacePage from '@/features/crm/BusinessWorkspacePage';
import type { BusinessSource } from '@/features/crm/business-sources';

export function FinanceTablePage({ source }: { source: BusinessSource }) {
  const [params] = useSearchParams();
  if (source === 'PAYMENTS' && params.get('caseFinance') === '1') return <CaseFinanceTasks />;
  if ((params.get('caseNo') || params.get('case')) && !params.get(source === 'COSTS' ? 'case' : 'contract'))
    return <FinanceWorkspace />;
  return <BusinessWorkspacePage source={source} />;
}
export default function FinanceWorkspace() {
  const [params, setParams] = useSearchParams();
  const caseNo = params.get('caseNo') || '';
  const caseId = params.get('case') || '';
  const lookup = caseId || caseNo;
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canReadCase = hasPermission('case.read');
  const [resolved, setResolved] = useState<{ number: string; record?: Case; error?: string }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!lookup || !canReadCase) return;
    let active = true;
    void (caseId ? caseApi.detail(caseId).then(r => ({ data: { list: [r.data] } })) : caseApi.list({ caseNo, page: 1, pageSize: 1 }))
      .then((result) => {
        if (active)
          setResolved({
            number: lookup,
            record: result.data.list[0],
            error: result.data.list.length ? undefined : '未找到可访问的案件，请核对编号。',
          });
      })
      .catch((e) => {
        if (active) setResolved({ number: lookup, error: requestErrorMessage(e) });
      });
    const timer = window.setInterval(() => setRevision((n) => n + 1), 5000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [caseNo, caseId, lookup, canReadCase, revision]);
  const current = resolved?.number === lookup ? resolved : undefined;
  const record = current?.record;
  const items = [
    ['payment', '/payments', '收款工作表'],
    ['invoice', '/invoices', '发票工作表'],
    ['refund', '/refunds', '退款减免工作表'],
    ['cost', '/costs', '财务成本台账'],
  ] as const;
  return (
    <div className="unified-area-page">
      <h1>财务工作区</h1>
      <p>共同工作表连接正式单据，个人视图、字段配置与办理状态保持同源。</p>
      {canReadCase && (
        <Input.Search
          key={caseNo}
          aria-label="案件编号查询"
          placeholder="输入完整案件编号"
          defaultValue={caseNo}
          allowClear
          enterButton="按案件查询"
          style={{ maxWidth: 500, marginBottom: 16 }}
          onSearch={(value) => setParams(value.trim() ? { caseNo: value.trim() } : {})}
        />
      )}
      {lookup && !canReadCase && (
        <Alert type="warning" title="当前岗位没有案件读取权限，无法解析案件财务关联。" />
      )}
      {lookup && canReadCase && !current && <Spin aria-label="正在查询案件财务" />}
      {current?.error && (
        <Alert
          type="error"
          title={current.error}
          action={<Button onClick={() => setRevision((n) => n + 1)}>重试</Button>}
        />
      )}
      {record && (
        <Space wrap style={{ marginBottom: 16 }}>
          <strong>
            {record.caseNo} · {record.title}
          </strong>
          <Link to={'/cases/' + record.id}>返回案件办理</Link>
        </Space>
      )}
      {record && !record.contractId && (
        <Alert
          type="info"
          action={<Link to={'/payments?caseFinance=1&caseNo=' + encodeURIComponent(caseNo)}>案件财务待办</Link>}
          title="无需合同的案件审批通过后，可从收款管理的“案件财务待办”登记收款和发票。"
        />
      )}
      {(!lookup || record) && (
        <div className="unified-app-grid">
          {items
            .filter(([kind]) => hasPermission(`menu.${kind}`) && hasPermission(`${kind}.read`))
            .filter(([kind]) => !lookup || kind === 'cost' || record?.contractId)
            .map(([kind, path, title]) => (
              <Link
                className="unified-app-card"
                key={kind}
                to={
                  path +
                  (record
                    ? '?' +
                      new URLSearchParams({
                        caseNo: record.caseNo,
                        case: record.id,
                        ...(record.contractId ? { contract: record.contractId } : {}),
                      })
                    : '')
                }
              >
                <span>
                  <strong>{title}</strong>
                  <small>{record ? '查看本案件关联单据' : '选择授权工作表与个人视图'}</small>
                </span>
              </Link>
            ))}
        </div>
      )}
      {lookup && (
        <p>
          <Link to="/finance">清除案件查询</Link>
        </p>
      )}
    </div>
  );
}
