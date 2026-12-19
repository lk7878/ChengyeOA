import request from '@/api/request';
import type { ApiResponse } from '@/types';
import { ImportHrBonuses, HrBonusDetails } from './HrBonusPayroll';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Alert, Button, Form, Input, Space, Spin, Tag, Upload, message } from 'antd';
import Modal from '@/components/DraggableModal';
import { Link } from 'react-router';
import Table from '@/components/ResizableTable';
import FilePreviewButton, { filePreviewWidth } from '@/features/files/FilePreviewButton';
import { showRequestError } from '@/api/errors';
import { PayrollCorrectionHistory, PayrollCorrectionRequest } from './PayrollCorrection';
import { disbursementCounts, PayrollDisbursementProof, RegisterPayrollDisbursement } from './PayrollDisbursement';
import { integrationApi, type PayrollBatch } from '@/api/business-integration';
import {
  approvalMaterialsApi,
  decodeAttachment,
  downloadBlob,
  type ApprovalAttachment,
} from '@/api/approval-materials';
import { useAuthStore } from '@/stores/authStore';
const OfficeEditor = lazy(() => import('../approvals/materials/OfficeEditor'));
const labels: Record<string, string> = {
  PENDING: '审批中',
  APPROVED: '已通过 / 待发放',
  REJECTED: '已驳回',
  WITHDRAWN: '已撤回',
};

export default function PayrollPanel() {
  const canCreate = useAuthStore(
    (s) => (s.hasPermission('payroll.create') || s.hasPermission('performance.create')) && s.hasPermission('approval.apply'),
  );
  const mayUseTemplate=useAuthStore(s=>s.hasPermission('payroll.create'));
  const [template,setTemplate]=useState(false);
  useEffect(()=>{
    let active=true;
    if(mayUseTemplate)void request.get<ApiResponse<{available:boolean}>>('/v1/branch-templates/payroll',{suppressGlobalError:true})
      .then(r=>{if(active)setTemplate(r.data.available);}).catch(()=>{if(active)setTemplate(false);});
    return ()=>{active=false;};
  },[mayUseTemplate]);
  const canUpdate = useAuthStore(
    (s) => (s.hasPermission('payroll.update') || s.hasPermission('performance.update')) && s.hasPermission('approval.apply'),
  );
  const canReadApprovals = useAuthStore(s => s.hasPermission('approval.read'));
  const [rows, setRows] = useState<PayrollBatch[]>([]),
    [total, setTotal] = useState(0),
    [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [periodEdit, setPeriodEdit] = useState<{ row: PayrollBatch; period: string }>();
  const [correctedPeriod, setCorrectedPeriod] = useState<string>();
  const [deleting, setDeleting] = useState<PayrollBatch>();
  const [voiding, setVoiding] = useState<PayrollBatch>();
  const [registering, setRegistering] = useState<PayrollBatch>();
  const [proofBatch, setProofBatch] = useState<PayrollBatch>();
  const [bonusBatch, setBonusBatch] = useState<PayrollBatch>();
  const [bonusDetails, setBonusDetails] = useState<PayrollBatch>();
  const [historyId, setHistoryId] = useState<string>();
  const [open, setOpen] = useState(false),
    [file, setFile] = useState<ApprovalAttachment>();
  const [editing, setEditing] = useState<{ row: PayrollBatch; bytes: ArrayBuffer }>(),
    [dirty, setDirty] = useState(false);
  const [form] = Form.useForm<{ title: string; period: string }>();
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await integrationApi.payroll(page);
      setRows(res.data.list);
      setTotal(res.data.total);
      setError('');
    } catch {
      setError('工资表加载失败，请重试');
    } finally {
      setLoading(false);
    }
  }, [page]);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) void load();
    });
    return () => {
      active = false;
    };
  }, [load]);
  const download = async (row: PayrollBatch) => {
    try {
      const res = await approvalMaterialsApi.download(row.attachmentId);
      downloadBlob(
        new Blob([decodeAttachment(res.data.base64)], { type: res.data.mimeType }),
        res.data.fileName,
      );
    } catch {
      message.error('文件下载失败');
    }
  };
  const openEditor = async (row: PayrollBatch) => {
    setBusy(true);
    try {
      const res = await approvalMaterialsApi.download(row.attachmentId, 'PREVIEW');
      setEditing({ row, bytes: decodeAttachment(res.data.base64).buffer });
      setDirty(false);
    } catch {
      message.error('文件加载失败');
    } finally {
      setBusy(false);
    }
  };
  const saveEdited = async (next: File, exportCopy?: boolean) => {
    if (!editing || !canUpdate || !editing.row.draftEditable) return;
    setBusy(true);
    try {
      const attachment = (await approvalMaterialsApi.upload(next, editing.row.attachmentId)).data;
      const row = (
        await integrationApi.savePayroll(
          {
            title: editing.row.title,
            period: editing.row.period,
            attachmentId: attachment.id,
            version: editing.row.version,
          },
          editing.row.id,
        )
      ).data;
      setEditing({ ...editing, row });
      setDirty(false);
      await load();
      if (exportCopy) downloadBlob(next, next.name);
      message.success('修改版已保存');
    } finally {
      setBusy(false);
    }
  };
  const savePeriod = async () => {
    if (busy || !periodEdit || !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodEdit.period)) return;
    setBusy(true);
    try {
      await integrationApi.changePayrollPeriod(periodEdit.row.id, { period: periodEdit.period, version: periodEdit.row.version });
      setCorrectedPeriod(periodEdit.period);
      setPeriodEdit(undefined);
      await load();
      message.success('工资月份已保存');
    } catch (cause) {
      showRequestError(cause, '工资月份保存失败');
      await load();
    } finally {
      setBusy(false);
    }
  };
  const deleteDraft = async () => {
    if (!deleting || busy) return;
    setBusy(true);
    try {
      await integrationApi.deletePayrollDraft(deleting.id, deleting.version);
      if (periodEdit?.row.id === deleting.id) setPeriodEdit(undefined);
      setDeleting(undefined);
      if (page > 1 && rows.length === 1) setPage(page - 1);
      else await load();
      message.success('工资草稿已删除');
    } catch (cause) {
      showRequestError(cause, '工资草稿删除失败');
      setDeleting(undefined);
      await load();
    } finally {
      setBusy(false);
    }
  };
  const closeEditor = () => {
    if (busy) return;
    if (dirty)
      Modal.confirm({
        title: '尚有未保存的修改，确认放弃？',
        okText: '放弃修改',
        onOk: () => {
          setEditing(undefined);
          setDirty(false);
        },
      });
    else setEditing(undefined);
  };
  return (
    <section>
      <Alert
        showIcon
        type="info"
        title="工资表支持 XLSX 上传、在线编辑、保存和下载。双击可编辑草稿的工资月份，保存后继续办理。"
        description="导入案件绩效或人事奖金时，系统同步核算并保存应发、实发金额。人事奖金叠加至“其他应发”，请在案件绩效导入后办理。在线手动修改其他数值后，请在 Excel 中重算公式。预览按明细核算显示合计；已审批的历史文件不会自动改写。文件仅上传者及对应审批参与人可读取，审批通过只记为待发放。"
        style={{ marginBottom: 16 }}
      />
      <Space style={{ marginBottom: 16 }}>
        <Button onClick={() => void load()}>刷新工资表</Button>
        {canCreate && (
          <Button
            type="primary"
            onClick={() => {
              form.resetFields();
              setFile(undefined);
              setOpen(true);
            }}
          >
            导入工资表
          </Button>
        )}
        {canCreate && mayUseTemplate && template && <Button onClick={async()=>{
          try {
            const r=await request.get<ApiResponse<{base64:string}>>('/v1/branch-templates/payroll?download=1');
            downloadBlob(new Blob([decodeAttachment(r.data.base64)]),'工资表模板.xlsx');
          } catch { /* handled by request */ }
        }}>下载分所工资模板</Button>}
        <Link to="/approvals">前往审批管理</Link>
      </Space>
      {error && <Alert type="error" title={error} />}
      {correctedPeriod && (
        <Alert type="success" showIcon title={`工资月份已修改为 ${correctedPeriod}`}
          action={<Link to={`/case-performance?tab=finance&period=${correctedPeriod}`}>打开对应月份的财务月汇总</Link>} />
      )}
      <Table<PayrollBatch>
        locale={{ emptyText: '暂无工资表' }}
        rowKey="id"
        dataSource={rows}
        loading={loading}
        pagination={{ current: page, total, pageSize: 20, showSizeChanger: false, onChange: setPage }}
        columns={[
          { title: '工资表名称', dataIndex: 'title', width: 210 },
          {
            title: '工资月份',
            dataIndex: 'period',
            width: 220,
            render: (_, row) => {
              if (!canUpdate || !row.draftEditable) return <span aria-readonly="true">{row.period}</span>;
              if (periodEdit?.row.id === row.id) {
                return (
                  <Space wrap size={4}>
                    <Input type="month" size="small" aria-label="修改工资月份" autoFocus value={periodEdit.period} disabled={busy}
                      onChange={event => setPeriodEdit({ ...periodEdit, period: event.target.value })}
                      onKeyDown={event => {
                        if (event.key === 'Escape' && !busy) setPeriodEdit(undefined);
                      }} />
                    <Button type="primary" size="small" loading={busy}
                      disabled={!periodEdit.period || periodEdit.period === periodEdit.row.period}
                      onClick={() => void savePeriod()}>保存</Button>
                    <Button size="small" disabled={busy} onClick={() => setPeriodEdit(undefined)}>取消</Button>
                  </Space>
                );
              }
              return (
                <Button type="link" size="small" disabled={busy} title="双击修改工资月份"
                  aria-label={`工资月份 ${row.period}，双击或按回车编辑`}
                  onDoubleClick={() => setPeriodEdit({ row, period: row.period })}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setPeriodEdit({ row, period: row.period });
                    }
                  }}>{row.period}</Button>
              );
            },
          },
          { title: '当前文件', key: 'file', width: 240, render: (_, r) => r.attachment.fileName },
          {
            title: '办理状态',
            key: 'status',
            width: 150,
            render: (_, r) => (
              <Tag color={r.voidRequest?.status === 'PENDING' ? 'orange' : undefined}>
                {r.voidRequest?.status === 'APPROVED' ? '已作废' : r.voidRequest?.status === 'PENDING' ? '作废审核中' :
                  r.disbursement ? '已登记发放' : disbursementCounts(r).proofOnly ? '关联明细已登记' :
                    r.hasPayment ? '已有发放登记' : r.instance ? labels[r.instance.status] || r.instance.status : '草稿'}
              </Tag>
            ),
          },
          {
            title: '操作',
            key: 'actions',
            width: 350,
            render: (_, r) => (
              <Space wrap>
                <FilePreviewButton link payroll disabled={busy} name={r.attachment.fileName}
                  url={'/api/v1/approval-files/' + encodeURIComponent(r.attachmentId)} />
                {r.draftEditable && canUpdate && <Button type="link" disabled={busy} onClick={() => void openEditor(r)}>编辑工资表</Button>}
                <Button type="link" onClick={() => void download(r)}>
                  下载
                </Button>
                {r.canImportHrBonuses && canUpdate && <Button type="link" disabled={busy} onClick={() => setBonusBatch(r)}>导入人事奖金</Button>}
                {!!r.hrBonuses?.length && <Button type="link" onClick={() => setBonusDetails(r)}>人事奖金明细</Button>}
                {!r.instance && canUpdate && canReadApprovals && (
                  <Link to={'/approvals?payroll=' + encodeURIComponent(r.id)}>发起审批</Link>
                )}
                {r.instance && canReadApprovals && <Link to={'/approvals?instance=' + r.instance.id}>查看审批</Link>}
                {r.draftEditable && canUpdate && r.canDeleteDraft !== false && (
                  <Button type="link" danger disabled={busy} onClick={() => setDeleting(r)}>删除草稿</Button>
                )}
                {r.canRegisterDisbursement && canUpdate && (
                  <Button type="link" disabled={busy} onClick={() => setRegistering(r)}>
                    {disbursementCounts(r).proofOnly ? '补录发放凭证' : '整批登记发放'}
                  </Button>
                )}
                {r.disbursement && <Button type="link" onClick={() => setProofBatch(r)}>查看发放凭证</Button>}
                {r.canRequestVoid && canUpdate && <Button type="link" danger disabled={busy} onClick={() => setVoiding(r)}>申请作废并更正</Button>}
                {(r.voidRequest || r.correctionOf) && <Button type="link" onClick={() => setHistoryId(r.id)}>更正记录</Button>}
                {r.voidRequest?.status === 'PENDING' && canUpdate && <Button type="link" onClick={() => {
                  const pending = r.voidRequest!;
                  Modal.confirm({
                    title: '撤回工资作废申请？', okText: '撤回申请', cancelText: '取消',
                    content: '撤回后原批次恢复办理。',
                    onOk: async () => {
                      try {
                        await integrationApi.decidePayrollVoid(pending.id, { action: 'withdraw', version: pending.version });
                        await load();
                      } catch (cause) {
                        showRequestError(cause);
                        await load();
                      }
                    },
                  });
                }}>撤回作废申请</Button>}
                {canCreate && !r.disbursement && !r.hasPayrollHistory && r.voidRequest?.status !== 'PENDING' && r.voidRequest?.status !== 'APPROVED' && (
                  <Button
                    type="link"
                    disabled={busy}
                    title="只复制工资文件和月份，原批次状态不变"
                    onClick={async () => {
                      setBusy(true);
                      try {
                        const next = (await approvalMaterialsApi.clone(r.attachmentId)).data;
                        await integrationApi.savePayroll({
                          title: r.title + '（副本）',
                          period: r.period,
                          attachmentId: next.id,
                        });
                        await load();
                      } catch {
                        message.error('复制未完成');
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    复制草稿
                  </Button>
                )}
              </Space>
            ),
          },
        ]}
      />
      {bonusBatch && <ImportHrBonuses key={bonusBatch.id} batch={bonusBatch} close={() => setBonusBatch(undefined)} saved={() => { setBonusBatch(undefined); void load(); }} />}
      {bonusDetails && <HrBonusDetails batch={bonusDetails} canUpdate={canUpdate} close={() => setBonusDetails(undefined)} saved={() => { setBonusDetails(undefined); void load(); }} />}
      {registering && <RegisterPayrollDisbursement batch={registering} close={() => setRegistering(undefined)}
        saved={() => { setRegistering(undefined); void load(); }} />}
      {proofBatch?.disbursement && <PayrollDisbursementProof record={proofBatch.disbursement} close={() => setProofBatch(undefined)} />}
      {voiding && <PayrollCorrectionRequest batch={voiding} close={() => setVoiding(undefined)}
        saved={() => { setVoiding(undefined); void load(); }} />}
      {historyId && <PayrollCorrectionHistory key={historyId} id={historyId} close={() => setHistoryId(undefined)} navigateTo={setHistoryId} />}
      <Modal title="删除工资草稿" open={!!deleting} onOk={() => void deleteDraft()} onCancel={() => {
        if (!busy) setDeleting(undefined);
      }} confirmLoading={busy} okText="删除" okButtonProps={{ danger: true }} cancelText="取消">
        {deleting && <p>确认删除「{deleting.title}」（工资月份 {deleting.period}）？系统会保留操作记录和上传的附件。</p>}
      </Modal>
      <Modal
        okText="确定"
        cancelText="取消"
        title="导入工资表"
        open={open}
        confirmLoading={busy}
        onOk={() => form.submit()}
        onCancel={() => {
          if (!busy) setOpen(false);
        }}
        destroyOnHidden
      >
        <Form
          form={form}
          layout="vertical"
          onFinish={async (values) => {
            if (!file) {
              message.error('请上传 XLSX 工资表');
              return;
            }
            setBusy(true);
            try {
              await integrationApi.savePayroll({ ...values, attachmentId: file.id });
              setOpen(false);
              await load();
              message.success('工资表草稿已保存');
            } catch {
              message.error('保存未完成，输入已保留');
            } finally {
              setBusy(false);
            }
          }}
        >
          <Form.Item
            label="工资表名称"
            name="title"
            rules={[{ required: true, whitespace: true, message: '请输入工资表名称' }]}
          >
            <Input aria-label="工资表名称" maxLength={200} />
          </Form.Item>
          <Form.Item
            label="工资月份"
            name="period"
            rules={[
              { required: true, pattern: /^\d{4}-(0[1-9]|1[0-2])$/, message: '请输入 YYYY-MM，如 2026-09' },
            ]}
          >
            <Input type="month" aria-label="工资月份" />
          </Form.Item>
          <Upload
            accept=".xlsx"
            maxCount={1}
            showUploadList={false}
            disabled={busy}
            beforeUpload={async (selected) => {
              if (!/\.xlsx$/i.test(selected.name) || selected.size > 10 * 1024 * 1024) {
                message.error('请上传不超过 10 MB 的 XLSX 文件；XLS 请先另存为 XLSX');
                return false;
              }
              setBusy(true);
              try {
                setFile((await approvalMaterialsApi.upload(selected)).data);
              } catch {
                message.error('上传失败，请重试');
              } finally {
                setBusy(false);
              }
              return false;
            }}
          >
            <Button loading={busy}>选择 Excel 工资表</Button>
          </Upload>
          <p>{file?.fileName || '尚未上传文件'}</p>
        </Form>
      </Modal>
      <Modal
        okText="确定"
        cancelText="取消"
        title={editing?.row.title}
        open={!!editing}
        onCancel={closeEditor}
        footer={null}
        width={filePreviewWidth}
        destroyOnHidden
        maskClosable={false}
      >
        {editing && (
          <Suspense fallback={<Spin />}>
            <OfficeEditor
              bytes={editing.bytes}
              fileName={editing.row.attachment.fileName}
              readOnly={!editing.row.draftEditable || !canUpdate}
              onDirty={setDirty}
              onSave={saveEdited}
            />
          </Suspense>
        )}
      </Modal>
    </section>
  );
}
