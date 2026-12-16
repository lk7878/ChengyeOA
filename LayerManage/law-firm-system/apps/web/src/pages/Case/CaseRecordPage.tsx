import { beijingTime, dateText, editTime, precisionOf } from '@/features/workspaces/date-precision';
import { attachmentSizeLimit, readAttachmentBase64 } from '@/features/workspaces/attachment-upload';
import FilePreviewButton from '@/features/files/FilePreviewButton';
import FieldInput from '@/features/workspaces/FieldInput';
import { initialValues } from '@/features/workspaces/editing';
import ConflictCheck from './ConflictCheck';
import { useContractIntake } from './useContractIntake';
import { caseOrganizationTree } from './case-organization-tree';
import LinkedContractCase from './LinkedContractCase';
import { BusinessTableLinks } from '@/features/crm/BusinessWorkspacePage';
import { get, errorMessage } from '@/features/workspaces/api';
import type { Directory, Workspace, TableDetail } from '@/features/workspaces/types';
import { Link, useLocation, useNavigate, useSearchParams, useParams } from 'react-router';
import { integrationApi } from '@/api/business-integration';
import { contractApi } from '@/api/contract';
import type { ContractView } from '@/api/contract';
import React, { useEffect, useState } from 'react';
import {
  Button,
  Card,
  Col,
  DatePicker,
  Alert,
  Form,
  Input,
  InputNumber,
  List,
  Popconfirm,
  Row,
  Select,
  Space,
  Tag,
  Timeline,
  TreeSelect,
  message,
} from 'antd';
import Modal from '@/components/DraggableModal';
import {
  CheckCircleOutlined,
  DeleteOutlined,
  DownloadOutlined,
  MessageOutlined,
  PaperClipOutlined,
  PlusOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { caseApi } from '@/api/business';
import { customerApi } from '@/api/customer';
import type { UploadFile } from 'antd';
import { Upload, Divider } from 'antd';
import IntakeFields from './IntakeFields';
import { ATTACHMENT_CATEGORIES, INTAKE_FIELDS, intakeSelections } from './intake-contract';
import type { CaseIntake, IntakeAttachment } from './intake-contract';
import { caseDraft, clearCaseDraft } from './case-draft';
import { requestErrorMessage, showRequestError } from '@/api/errors';
import { useAuthStore } from '@/stores/authStore';
import type { Case, CaseFile, CaseTask, Communication, Employee } from '@/types';
import type { CustomerView } from '@/api/types';

const STATUS_META: Record<string, { text: string; color: string }> = {
  PENDING: { text: '待受理', color: 'blue' },
  ACCEPTED: { text: '已受理', color: 'cyan' },
  PROCESSING: { text: '办理中', color: 'orange' },
  CLOSED: { text: '已结案', color: 'green' },
  ARCHIVED: { text: '已归档', color: 'default' },
};

const PRIORITY_META: Record<string, { text: string; color: string }> = {
  LOW: { text: '低', color: 'default' },
  NORMAL: { text: '普通', color: 'blue' },
  HIGH: { text: '高', color: 'orange' },
  URGENT: { text: '紧急', color: 'red' },
};


// CaseTask nodeType 枚举（镜像后端 CASE_TASK_NODE_TYPES）。
const TASK_NODE_TYPES = [
  '立案准备',
  '材料收集',
  '立案提交',
  '开庭',
  '文书提交',
  '裁判反馈',
  '执行',
  '结案',
] as const;

// Communication type 枚举（镜像后端 CASE_COMMUNICATION_TYPES）。
const COMM_TYPES: Record<string, string> = {
  PHONE: '电话',
  MEETING: '会议',
  WECHAT: '微信',
  EMAIL: '邮件',
  OTHER: '其他',
};

const TASK_STATUS_META: Record<string, { text: string; color: string }> = {
  PENDING: { text: '待办理', color: 'default' },
  IN_PROGRESS: { text: '办理中', color: 'processing' },
  COMPLETED: { text: '已完成', color: 'success' },
  OVERDUE: { text: '已逾期', color: 'error' },
};

interface CreateFormValues {
  worksheetValues?: Record<string,unknown>;
  conflictReview?: {fingerprint: string; reason: string};
  contractId?: string;
  branchId?: string;
  workspaceId?: string;
  intakeData?: Record<string, string | string[] | boolean | dayjs.Dayjs | null>;
  customerId: string;
  lawyerId?: string;
  caseType: string;
  fee?: string | null;
  description?: string;
}

interface CloseFormValues {
  result?: string;
  satisfaction?: number;
}

interface CreateTaskFormValues {
  name: string;
  nodeType: string;
  dueDate?: dayjs.Dayjs;
  remark?: string;
}

interface CreateCommFormValues {
  type: string;
  content: string;
  isKey?: boolean;
}

export default function CaseRecordPage() {
  const { id } = useParams();
  const location = useLocation();
  const userId = useAuthStore((s) => s.userInfo?.id);
  const resumeId =
    location.state?.resumeCase && caseDraft.ownerId === userId ? caseDraft.editingCase?.id : undefined;
  return <CaseRecordEditor key={id || resumeId || 'new'} id={id || resumeId} />;
}
const CaseRecordEditor: React.FC<{ id?: string }> = ({ id }) => {
  const navigate = useNavigate();
  const location = useLocation();
  const canSmartCase=useAuthStore(s=>s.hasPermission('menu.smart_case'));
  const ownerId = useAuthStore((s) => s.userInfo?.id);

  const mounted = React.useRef(true);
  const createAttempt = React.useRef<{ body: string; key: string } | undefined>(undefined);
  const [error, setError] = useState('');
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [directory, setDirectory] = useState<Directory>();
  const resumeCase = Boolean(location.state?.resumeCase && caseDraft.ownerId === ownerId);
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerSearching, setCustomerSearching] = useState(false);
  const customerSearchSequence = React.useRef(0);
  const [customerSearchError, setCustomerSearchError] = useState('');
  const [customerSearchRetry, setCustomerSearchRetry] = useState(0);
  const [customerCreateOpen, setCustomerCreateOpen] = useState(false);
  const [customerCreating, setCustomerCreating] = useState(false);
  const [customerCreateError, setCustomerCreateError] = useState('');
  const [customerForm] = Form.useForm<{ name: string; phone: string; address?: string; customerType: 'INDIVIDUAL' | 'ENTERPRISE' }>();
  const [departments, setDepartments] = useState<{ value: string; label: string }[]>([]);
  const [attachments, setAttachments] = useState<Record<string, UploadFile[]>>(() =>
    resumeCase ? (caseDraft.attachments ?? {}) : {},
  );
  const [editingCase, setEditingCase] = useState<Case | undefined>(() =>
    resumeCase ? caseDraft.editingCase : undefined,
  );
  const [editingLoading, setEditingLoading] = useState<string>();
  const [deleting, setDeleting] = useState<string>();

  const canReadContracts = useAuthStore(s => s.hasPermission('contract.read'));
  const canCreateGlobal = useAuthStore((state) => state.hasPermission('case.create'));
  const canUpdate = useAuthStore((state) => state.hasPermission('case.update'));
  const canDelete = useAuthStore((state) => state.hasPermission('case.delete'));
  const canClose = useAuthStore((state) => state.hasPermission('case.close'));
  const canAssessment=useAuthStore(state=>state.hasPermission('quality.assessment.read'));
  const canTask = useAuthStore((state) => state.hasPermission('case.task.manage'));
  const canCommunicate = useAuthStore((state) => state.hasPermission('case.communication.create'));

  const [searchParams] = useSearchParams();
  const sourceTable = !id ? searchParams.get('table') : null;
  const [worksheetResult,setWorksheetResult] = useState<{ tableId: string; data?: TableDetail; error?: string }>();
  const worksheet = worksheetResult?.tableId === sourceTable ? worksheetResult.data : undefined;
  const worksheetError = worksheetResult?.tableId === sourceTable ? worksheetResult.error ?? '' : '';
  const canCreate = sourceTable ? !!worksheet?.businessPermissions?.includes('case.create') : canCreateGlobal;
  const canCreateCustomer = canCreate && !id;
  const [screenRevision,setScreenRevision]=useState(0);
  useEffect(()=>{
    if (!sourceTable) return;
    let active=true;
    void get<TableDetail>('/tables/'+encodeURIComponent(sourceTable)).then(d=>{
      if (!active) return;
      if(d.table.source!=='CASES'||d.access.level<2||d.access.add===false) setWorksheetResult({ tableId: sourceTable, error: '当前工作表不允许新建案件。' });
      else if (['customerName','caseType'].some(key=>!d.fields.some(f=>f.options.businessKey===key && !d.access.readonly.includes(f.id)))) setWorksheetResult({ tableId: sourceTable, error: '工作表权限缺少建案必需的客户或案由字段。' });
      else setWorksheetResult({ tableId: sourceTable, data: d });
    }).catch(e=>{if(active)setWorksheetResult({ tableId: sourceTable, error: errorMessage(e) })});
    return()=>{active=false};
  },[sourceTable]);
  const [workspaceId, setWorkspaceId] = useState(
    String(resumeCase ? caseDraft.values?.workspaceId || '' : searchParams.get('workspace') || ''),
  );
  const intakeWorkspaceId = worksheet?.access.workspaceId || workspaceId;
  const [binding, setBinding] = useState<Case>();
  const [contractSearch,setContractSearch]=useState('');
  const [upstreamContracts, setUpstreamContracts] = useState<ContractView[]>([]);
  const [financeContracts, setFinanceContracts] = useState<ContractView[]>([]);
  const [financeContractId, setFinanceContractId] = useState<string>();
  const [bindingBusy, setBindingBusy] = useState(false);
  const canBindFinance = useAuthStore(
    (s) => s.hasPermission('case.update') && s.hasPermission('contract.read'),
  );

  const [customers, setCustomers] = useState<CustomerView[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);

  const [createOpen, setCreateOpen] = useState(!id || resumeCase);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [customUploads, setCustomUploads] = useState(0);
  const [caseSaveError, setCaseSaveError] = useState<{ message: string; atAttachments: boolean }>();
  const attachmentSection = React.useRef<HTMLDivElement>(null);
  const printField = worksheet?.fields.find(field => field.type === 'FILE' &&
    field.name?.normalize('NFKC').trim() === '合同附件(打印)' && !field.options.businessKey);
  const [createForm] = Form.useForm<CreateFormValues>();
  const selectedUpstreamContractId = Form.useWatch('contractId', createForm);
  const linkedIntakeContractId = editingCase?.contractId || selectedUpstreamContractId;
  const contractIntake = useContractIntake(createForm, editingCase ? undefined : selectedUpstreamContractId, true, createOpen);

  const [closeOpen, setCloseOpen] = useState(false);
  const [closeSubmitting, setCloseSubmitting] = useState(false);
  const [closeForm] = Form.useForm<CloseFormValues>();

  const [taskOpen, setTaskOpen] = useState(false);
  const [taskSubmitting, setTaskSubmitting] = useState(false);
  const [taskForm] = Form.useForm<CreateTaskFormValues>();

  const [commOpen, setCommOpen] = useState(false);
  const [commSubmitting, setCommSubmitting] = useState(false);
  const [commForm] = Form.useForm<CreateCommFormValues>();

  const [detail, setDetail] = useState<Case | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  useEffect(() => {
    let active = true;
    if (createOpen)
      void get<{ workspaces: Workspace[] }>('/workspaces')
        .then((value) => {
          if (active) {
            setWorkspaces(value.workspaces);
            setWorkspaceId((current) => current || value.workspaces[0]?.id || '');
          }
        })
        .catch((e) => {
          if (active) setError(errorMessage(e));
        });
    return () => {
      active = false;
    };
  }, [createOpen]);
  useEffect(() => {
    let active = true;
    if (intakeWorkspaceId && createOpen && (!sourceTable || worksheet))
      void get<Directory>('/collaboration/options?workspaceId=' + encodeURIComponent(intakeWorkspaceId) +
        (sourceTable ? '&tableId=' + encodeURIComponent(sourceTable) : '') + (!editingCase ? '&caseIntake=1' : ''))
        .then((value) => {
          if (active) {
            setDirectory(value);
            if (!editingCase) {
              const choices = value.caseOrganizations ?? [];
              const current = createForm.getFieldValue('branchId');
              if (!choices.some(choice => choice.id === current))
                createForm.setFieldValue('branchId', choices.length === 1 ? choices[0].id : undefined);
            }
            setEmployees(value.employees as Employee[]);
            setDepartments(value.organizations.map((o) => ({ value: o.id, label: o.label ?? o.name })));
          }
        })
        .catch((e) => {
          if (active) setError(errorMessage(e));
        });
    return () => {
      active = false;
    };
  }, [intakeWorkspaceId, createOpen, sourceTable, worksheet, createForm, editingCase]);

  useEffect(() => {
    if (!resumeCase) return;
    createForm.setFieldsValue(caseDraft.values ?? {});
    const customer = location.state?.createdCustomer as CustomerView | undefined;
    if (customer) {
      createForm.setFieldValue('customerId', customer.id);
      void Promise.resolve().then(() =>
        setCustomers((previous) => [...previous.filter((item) => item.id !== customer.id), customer]),
      );
    }
    // Restore once when returning from customer management.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!createOpen || (sourceTable && !worksheet)) return;
    const sequence = ++customerSearchSequence.current;
    const timer = window.setTimeout(() => {
      setCustomerSearching(true);
      setCustomerSearchError('');
      const query = customerSearch.trim() ? { keyword: customerSearch.trim() } : {};
      const search = canCreateCustomer
        ? customerApi.searchForCase({ ...query, ...(sourceTable ? { worksheetId: sourceTable } : {}) })
        : customerApi.list({ page: 1, pageSize: 100, ...query });
      void search
        .then((res) => {
          if (sequence !== customerSearchSequence.current) return;
          setCustomers((previous) => {
            const selected = previous.find((item) => item.id === createForm.getFieldValue('customerId'));
            return [
              ...(selected && !res.data.list.some((item) => item.id === selected.id) ? [selected] : []),
              ...res.data.list,
            ];
          });
        })
        .catch((e) => {
          if (sequence === customerSearchSequence.current) setCustomerSearchError(errorMessage(e));
        })
        .finally(() => {
          if (sequence === customerSearchSequence.current) setCustomerSearching(false);
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      customerSearchSequence.current = sequence + 1;
    };
  }, [customerSearch, createOpen, createForm, sourceTable, worksheet, canCreateCustomer, customerSearchRetry]);

  const openCustomerCreate = () => {
    const name = customerSearch.trim();
    if (!name || !canCreateCustomer) return;
    customerForm.resetFields();
    customerForm.setFieldsValue({ name, customerType: 'INDIVIDUAL' });
    setCustomerCreateError('');
    setCustomerCreateOpen(true);
  };
  const saveIntakeCustomer = async () => {
    let values;
    try { values = await customerForm.validateFields(); } catch { return; }
    setCustomerCreating(true);
    setCustomerCreateError('');
    try {
      const { data } = await customerApi.createForCase({ ...values, ...(sourceTable ? { worksheetId: sourceTable } : {}) });
      const customer = data.customer;
      customerSearchSequence.current += 1;
      setCustomers(previous => [...previous.filter(item => item.id !== customer.id), customer]);
      createForm.setFieldValue('customerId', customer.id);
      if (!createForm.getFieldValue(['intakeData', 'customerPhone']))
        createForm.setFieldValue(['intakeData', 'customerPhone'], values.phone);
      setCustomerSearch('');
      setCustomerCreateOpen(false);
      message.success(data.reused ? '已关联已有客户' : '客户已创建并关联');
    } catch (e) { setCustomerCreateError(errorMessage(e)); }
    finally { setCustomerCreating(false); }
  };

  const openEdit = async (record: Case) => {
    setEditingLoading(record.id);
    try {
      const { data: current } = await caseApi.detail(record.id);
      const fields: CreateFormValues['intakeData'] = { ...current.intakeData };
      for (const [key, , kind] of INTAKE_FIELDS)
        if (kind === 'datetime' && fields[key]) fields[key] = dayjs(beijingTime(fields[key]));
        else if (kind === 'multi' && fields[key] !== undefined) fields[key] = intakeSelections(fields[key]);
        else if (kind === 'boolean' && fields[key] !== undefined) fields[key] = fields[key] === 'true';
      const stored: Record<string, UploadFile[]> = {};
      for (const file of current.files ?? []) {
        const category = file.category ?? '其他附件';
        (stored[category] ??= []).push({
          uid: file.id,
          name: file.fileName,
          size: file.fileSize,
          type: file.fileType,
          status: 'done',
        });
      }
      clearCaseDraft();
      setEditingCase(current);
      setAttachments(stored);
      setCustomerSearch('');
      setCaseSaveError(undefined);
      createForm.resetFields();
      createForm.setFieldsValue({
        customerId: current.customerId,
        lawyerId: current.lawyerId ?? undefined,
        caseType: current.caseType,
        fee: current.fee,
        description: current.description ?? '',
        intakeData: fields,
      });
      if (current.customerName)
        setCustomers((previous) =>
          previous.some((item) => item.id === current.customerId)
            ? previous
            : [...previous, { id: current.customerId, name: current.customerName } as CustomerView],
        );
      if (current.lawyerId && current.lawyerName)
        setEmployees((previous) =>
          previous.some((item) => item.id === current.lawyerId)
            ? previous
            : [...previous, { id: current.lawyerId!, name: current.lawyerName! } as Employee],
        );
      setCreateOpen(true);
    } catch (error) {
      showRequestError(error, '案件加载失败，请重试');
    } finally {
      setEditingLoading(undefined);
    }
  };

  const handleDelete = async (record: Case) => {
    setDeleting(record.id);
    try {
      await caseApi.remove(record.id, record.version);
      message.success('案件已删除');
      if (mounted.current) navigate('/cases');
    } catch (error) {
      showRequestError(error, '案件删除失败，请刷新后重试');
    } finally {
      setDeleting(undefined);
    }
  };

  useEffect(() => {
    let live = true;
    if (!createOpen || !canReadContracts) return;
    const timer=window.setTimeout(()=>{
      void contractApi.list({status:'EFFECTIVE',page:1,pageSize:100,keyword:contractSearch.trim() || undefined})
        .then(r=>{if(live)setUpstreamContracts(r.data.list)}).catch(()=>{if(live)setUpstreamContracts([])});
    },contractSearch ? 250 : 0);
    return ()=>{live=false;window.clearTimeout(timer)};
  }, [createOpen,contractSearch,canReadContracts]);
  const intakePrecision = (key:string) => precisionOf(worksheet?.fields.find(f => f.options.businessKey === 'intake.' + key), 'intake.' + key);
  const handleCreate = async (values: CreateFormValues) => {
    if (customUploads > 0 || (sourceTable && (!worksheet || worksheetError))) return;
    if (contractIntake.loading || contractIntake.error) { message.error(contractIntake.error || '正在读取合同资料，请稍候保存'); return; }
    setCreateSubmitting(true);
    setCaseSaveError(undefined);
    try {
      const intakeData: CaseIntake = {};
      for (const [key, , kind] of INTAKE_FIELDS) {
        if (key === 'businessDepartment') continue;
        const value = values.intakeData?.[key];
        if (value !== undefined && value !== null && value !== '')
          intakeData[key] =
            kind === 'datetime' && dayjs.isDayjs(value) ? editTime(value.format('YYYY-MM-DDTHH:mm:ss'), editingCase?.intakeData?.[key], intakePrecision(key))! : kind === 'multi' ? JSON.stringify(value) : String(value).trim();
      }
      if (!intakeSelections(intakeData.agencyProcedure).includes('自定义')) delete intakeData.customProcedure;
      if (linkedIntakeContractId) for (const key of ['contractNumber', 'signedDate', 'region', 'customerPhone'] as const) delete intakeData[key];
      const fileInputs: IntakeAttachment[] = [];
      for (const category of ATTACHMENT_CATEGORIES) {
        for (const upload of attachments[category] ?? []) {
          const file = upload.originFileObj;
          if (!file && editingCase?.files?.some((stored) => stored.id === upload.uid)) continue;
          if (!file) throw new Error('附件读取失败，请重新选择');
          const base64 = await readAttachmentBase64(file);
          fileInputs.push({
            category,
            fileName: file.name,
            fileType: file.type || 'application/octet-stream',
            base64,
          });
        }
      }
      const payload = {
        ...(sourceTable ? { worksheetId:sourceTable, worksheetValues:values.worksheetValues } : {}),
        ...(values.conflictReview ? { conflictReview: values.conflictReview } : {}),
        intakeData,
        ...(fileInputs.length ? { attachments: fileInputs } : {}),
        customerId: values.customerId,
        caseType: values.caseType,
        ...(values.lawyerId ? { lawyerId: values.lawyerId } : {}),
        ...(editingCase && values.fee != null ? {fee:String(values.fee)} : {}),
        ...(values.description !== undefined ? {description:values.description.trim()} : {}),
      };
      let saved: Case;
      if (editingCase) {
        const retained = new Set(
          Object.values(attachments)
            .flat()
            .map((file) => file.uid),
        );
        saved = (
          await caseApi.update(editingCase.id, {
            ...payload,
            version: editingCase.version,
            removeAttachmentIds: (editingCase.files ?? [])
              .filter((file) => !retained.has(file.id))
              .map((file) => file.id),
          })
        ).data;
      } else {
        const body = { ...payload, workspaceId: intakeWorkspaceId, contractId: values.contractId, branchId: values.branchId };
        const encoded = JSON.stringify(body);
        if (createAttempt.current?.body !== encoded) createAttempt.current = { body: encoded, key: crypto.randomUUID() };
        saved = (await caseApi.create({ ...body, idempotencyKey: createAttempt.current.key })).data;
      }
      if (!mounted.current) return;
      clearCaseDraft();
      setAttachments({});
      const printed = printField && values.worksheetValues?.[printField.id];
      const printCount = !editingCase && Array.isArray(printed) ? new Set(printed).size : 0;
      message.success(editingCase ? '案件已修改' : printCount
        ? `案件已创建，已关联 ${printCount} 份打印版合同` : '案件已创建');
      setCreateOpen(false);
      setContractSearch('');
      if (editingCase) await openDetailWithFiles(saved);
      else if (sourceTable) {
        const destination = new URLSearchParams({ table: sourceTable, record: saved.id });
        const sourceBase = searchParams.get('base');
        if (sourceBase) destination.set('base', sourceBase);
        if (intakeWorkspaceId) destination.set('workspace', intakeWorkspaceId);
        navigate('/cases?' + destination.toString(), { replace: true });
      }
      else navigate('/cases/' + saved.id, { replace: true });
    } catch (error) {
      const response = (error as { response?: { headers?: Record<string, string>; data?: {
        message?: string;
        errors?: { caseField?: { path: string; message: string }; fieldId?: string };
      } } })?.response;
      const code = response?.data?.message;
      if (code === 'CASE_CONFLICT_REVIEW_REQUIRED') setScreenRevision(n => n + 1);
      if (editingCase) {
        showRequestError(error, '案件未保存，请检查填写内容或附件后重试');
        return;
      }
      const details = response?.data?.errors;
      const worksheetField = worksheet?.fields.find(field => field.id === details?.fieldId);
      const path = details?.caseField?.path ??
        (code === 'CASE_INTAKE_ORGANIZATION_UNAVAILABLE' ? 'branchId' :
          code === 'CASE_CUSTOMER_UNAVAILABLE' ? 'customerId' :
          code === 'CASE_HANDLING_LAWYER_UNAVAILABLE' ? 'intakeData.handlingLawyer' :
          code === '请选择案件来源' || code?.startsWith('案件来源已停用') ? 'intakeData.caseSource' : undefined);
      const fieldName = worksheetField
        ? worksheetField.options.businessKey?.split('.') ?? ['worksheetValues', worksheetField.id]
        : path?.split('.');
      const reason = details?.caseField?.message ??
        (worksheetField && code === 'COLLAB_REQUIRED_FIELD' ? `请填写「${worksheetField.name}」` :
          worksheetField ? `「${worksheetField.name}」：${errorMessage(error)}` :
          requestErrorMessage(error, '案件未保存，请稍后重试'));
      if (fieldName && path !== 'attachments') {
        createForm.setFields([{ name: fieldName, errors: [reason] }]);
        requestAnimationFrame(() => createForm.scrollToField(fieldName, { focus: true }));
      } else {
        const requestId = response?.headers?.['x-request-id'];
        setCaseSaveError({ message: requestId ? `${reason}（请求编号 ${requestId}）` : reason, atAttachments: path === 'attachments' });
        if (path === 'attachments') requestAnimationFrame(() => attachmentSection.current?.scrollIntoView({ block: 'nearest' }));
      }
    } finally {
      setCreateSubmitting(false);
    }
  };

  const openClose = (record: Case) => {
    setDetail(record);
    closeForm.resetFields();
    setCloseOpen(true);
  };

  const handleClose = async (values: CloseFormValues) => {
    if (!detail) return;
    setCloseSubmitting(true);
    try {
      await caseApi.close(detail.id, {
        ...(values.result?.trim() ? { result: values.result.trim() } : {}),
        ...(values.satisfaction !== undefined ? { satisfaction: values.satisfaction } : {}),
      });
      message.success('案件已结案');
      setCloseOpen(false);
      await openDetailWithFiles(detail);
    } finally {
      setCloseSubmitting(false);
    }
  };

  const openCreateTask = () => {
    taskForm.resetFields();
    setTaskOpen(true);
  };

  const handleCreateTask = async (values: CreateTaskFormValues) => {
    if (!detail) return;
    setTaskSubmitting(true);
    try {
      await caseApi.createTask(detail.id, {
        name: values.name.trim(),
        nodeType: values.nodeType,
        ...(values.dueDate ? { dueDate: values.dueDate.toISOString() } : {}),
        ...(values.remark?.trim() ? { remark: values.remark.trim() } : {}),
      });
      message.success('任务已添加');
      setTaskOpen(false);
      await openDetailWithFiles(detail);
    } finally {
      setTaskSubmitting(false);
    }
  };

  const handleFlipTask = async (task: CaseTask, nextStatus: 'IN_PROGRESS' | 'COMPLETED') => {
    if (!detail) return;
    try {
      await caseApi.updateTask(detail.id, task.id, { status: nextStatus });
      message.success(nextStatus === 'COMPLETED' ? '任务已完成' : '任务已开始办理');
      await openDetailWithFiles(detail);
    } catch {
      // 共享拦截器已提示错误。
    }
  };

  const openCreateComm = () => {
    commForm.resetFields();
    setCommOpen(true);
  };

  const handleCreateComm = async (values: CreateCommFormValues) => {
    if (!detail) return;
    setCommSubmitting(true);
    try {
      await caseApi.createCommunication(detail.id, {
        type: values.type,
        content: values.content.trim(),
        ...(values.isKey ? { isKey: true } : {}),
      });
      message.success('沟通记录已添加');
      setCommOpen(false);
      await openDetailWithFiles(detail);
    } finally {
      setCommSubmitting(false);
    }
  };

  // SPEC-042：案件文件/证据（case.file.read/manage 门控）。
  const canReadFiles = useAuthStore((state) => state.hasPermission('case.file.read'));
  const canManageFilesGlobal = useAuthStore((state) => state.hasPermission('case.file.manage'));
  const canManageFiles = sourceTable ? !!worksheet?.businessPermissions?.includes('case.file.manage') : canManageFilesGlobal;
  const [files, setFiles] = useState<CaseFile[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [fileUploading, setFileUploading] = useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  const requestSequence = React.useRef(0);
  const [transitionBusy, setTransitionBusy] = useState(false);
  async function openDetailWithFiles(record: Case) {
    const sequence = ++requestSequence.current;
    setDetailLoading(true);
    try {
      const res = await caseApi.detail(record.id);
      if (!mounted.current || sequence !== requestSequence.current) return;
      setDetail(res.data);
      setError('');
      setFiles([]);
      if (canReadFiles) {
        setFilesLoading(true);
        try {
          const result = await caseApi.listFiles(record.id, { page: 1, pageSize: 100 });
          if (mounted.current && sequence === requestSequence.current) setFiles(result.data.list);
        } catch (e) {
          if (mounted.current && sequence === requestSequence.current) {
            setFiles([]);
            setError(errorMessage(e));
          }
        }
      }
    } catch (e) {
      if (mounted.current && sequence === requestSequence.current) {
        setDetail(null);
        setFiles([]);
        setError(errorMessage(e));
      }
    } finally {
      if (mounted.current && sequence === requestSequence.current) {
        setDetailLoading(false);
        setFilesLoading(false);
      }
    }
  }
  async function refreshCase() {
    if (id) await openDetailWithFiles({ id } as Case);
  }
  useEffect(() => {
    mounted.current = true;
    const sequenceRef = requestSequence;
    const refresh = () => {
      void refreshCase();
    };
    void Promise.resolve().then(refresh);
    const timer = window.setInterval(refresh, 5000);
    window.addEventListener('focus', refresh);
    return () => {
      mounted.current = false;
      sequenceRef.current++;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
    // The keyed editor preserves unsaved forms; every read rechecks current server scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, canReadFiles]);

  const handleFileSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !detail) return;
    setFileUploading(true);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result ?? '');
          const comma = result.indexOf(',');
          resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(new Error('read failed'));
        reader.readAsDataURL(file);
      });
      await caseApi.uploadFile(detail.id, {
        fileName: file.name,
        fileType: file.type || 'application/octet-stream',
        base64,
      });
      message.success('文件已上传');
      await refreshCase();
    } catch {
      // 共享拦截器已提示错误。
    } finally {
      setFileUploading(false);
    }
  };

  const handleDownloadFile = async (file: CaseFile) => {
    try {
      const res = await caseApi.downloadFile(file.id);
      const byteString = atob(res.data.base64);
      const bytes = new Uint8Array(byteString.length);
      for (let i = 0; i < byteString.length; i += 1) bytes[i] = byteString.charCodeAt(i);
      const blob = new Blob([bytes], { type: res.data.fileType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = res.data.fileName;
      link.click();
      URL.revokeObjectURL(url);
    } catch {
      // 共享拦截器已提示错误。
    }
  };

  const handleRemoveFile = async (file: CaseFile) => {
    try {
      await caseApi.removeFile(file.id);
      message.success('文件已删除');
      await refreshCase();
    } catch {
      // 共享拦截器已提示错误。
    }
  };

  const customerMap = new Map(customers.map((item) => [item.id, item.name]));
  const employeeMap = new Map(employees.map((item) => [item.id, item.name]));

  const intakeValue = (record: Case, key: string, kind: string) => {
    const value = record.intakeData?.[key as keyof CaseIntake];
    if (!value) return '-';
    if (kind === 'multi') return intakeSelections(value).join('、');
    if (kind === 'boolean') return value === 'true' ? '是' : '否';
    if (kind === 'datetime') return dateText(value,intakePrecision(key));
    if (key === 'handlingLawyer' && record.handlingLawyerName) return record.handlingLawyerName;
    if (kind === 'user') return employeeMap.get(value) ?? value;
    if (kind === 'department') return departments.find((item) => item.value === value)?.label ?? value;
    return kind === 'money' || kind === 'formulaMoney' ? `${value} 元` : kind === 'ratio' || kind === 'integerRatio' || kind === 'formulaRatio' ? `${value}%` : value;
  };
  const isTerminal = detail?.status === 'CLOSED' || detail?.status === 'ARCHIVED';

  return (
    <div>
      <Modal title="新建客户并关联案件" open={customerCreateOpen} onCancel={() => !customerCreating && setCustomerCreateOpen(false)}
        onOk={() => void saveIntakeCustomer()} confirmLoading={customerCreating} okText="保存并关联" cancelText="取消" destroyOnHidden>
        {customerCreateError && <Alert type="error" showIcon title={customerCreateError} />}
        <Form form={customerForm} layout="vertical" disabled={customerCreating}>
          <Form.Item name="name" label="客户名称" rules={[{ required: true, whitespace: true, message: '请输入客户名称' }, { max: 100 }]}><Input maxLength={100} /></Form.Item>
          <Form.Item name="phone" label="联系电话" rules={[{ required: true, whitespace: true, message: '请输入联系电话' }]}><Input maxLength={50} /></Form.Item>
          <Form.Item name="customerType" label="客户类型"><Select options={[{ value: 'INDIVIDUAL', label: '个人' }, { value: 'ENTERPRISE', label: '单位' }]} /></Form.Item>
          <Form.Item name="address" label="地址"><Input maxLength={500} /></Form.Item>
        </Form>
      </Modal>
      <Space wrap style={{ marginBottom: 16 }}>
        <Link to="/cases">返回案件工作表</Link>
        {id && <BusinessTableLinks source="CASES" recordId={id} />}{id&&canAssessment&&<Link to={"/cases/"+id+"/assessments"}>百分制满意度评估</Link>}
        {id&&canSmartCase&&<Link to={'/smart-case?caseId='+encodeURIComponent(id)} target="_blank" rel="noopener noreferrer">智慧办案 · 选择材料</Link>}
        {detail && <Link to={'/finance?case=' + encodeURIComponent(detail.id)}>关联财务</Link>}
      </Space>
      <h1>{id ? '案件详情与交付' : '新建案件'}</h1>
      {error && (
        <Alert type="error" title={error} action={<Button onClick={() => void refreshCase()}>重试</Button>} />
      )}
      {detail && (
        <>
          <Space size={0}>
            {canBindFinance && !detail.contractId && (
              <Button
                type="link"
                size="small"
                onClick={async () => {
                  setBindingBusy(true);
                  try {
                    const res = await contractApi.list({
                      page: 1,
                      pageSize: 100,
                      customerId: detail.customerId,
                    });
                    setFinanceContracts(res.data.list);
                    setFinanceContractId(undefined);
                    setBinding(detail);
                  } catch {
                    message.error('合同加载失败');
                  } finally {
                    setBindingBusy(false);
                  }
                }}
              >
                关联财务合同
              </Button>
            )}
            {canUpdate && (
              <Button
                type="link"
                size="small"
                disabled={['CLOSED', 'ARCHIVED'].includes(detail.status)}
                loading={editingLoading === detail.id}
                onClick={() => void openEdit(detail)}
              >
                修改
              </Button>
            )}
            {canDelete && (
              <Popconfirm
                title={`删除案件 ${detail.caseNo}？`}
                description={`将删除“${detail.title}”及其任务、沟通和附件，无法撤销。`}
                okText="删除"
                cancelText="取消"
                onConfirm={() => handleDelete(detail)}
              >
                <Button type="link" size="small" danger loading={deleting === detail.id}>
                  删除
                </Button>
              </Popconfirm>
            )}
            {canClose && detail.status !== 'CLOSED' && detail.status !== 'ARCHIVED' && (
              <Button
                type="link"
                size="small"
                icon={<CheckCircleOutlined />}
                onClick={() => openClose(detail)}
              >
                结案
              </Button>
            )}
          </Space>
          {((canUpdate && ['PENDING', 'ACCEPTED'].includes(detail.status)) ||
            (canClose && detail.status === 'CLOSED')) && (
            <Button
              loading={transitionBusy}
              onClick={async () => {
                if (transitionBusy) return;
                setTransitionBusy(true);
                const status =
                  detail.status === 'PENDING'
                    ? 'ACCEPTED'
                    : detail.status === 'ACCEPTED'
                      ? 'PROCESSING'
                      : 'ARCHIVED';
                try {
                  await caseApi.transition(detail.id, { status, version: detail.version });
                  await refreshCase();
                } catch (e) {
                  setError(errorMessage(e));
                } finally {
                  setTransitionBusy(false);
                }
              }}
            >
              {detail.status === 'PENDING'
                ? '受理案件'
                : detail.status === 'ACCEPTED'
                  ? '开始办理'
                  : '归档案件'}
            </Button>
          )}
        </>
      )}

      {/* 新建案件 */}
      <Modal
        title={editingCase ? '修改案件' : '新建案件'}
        open={createOpen}
        onCancel={() => {
          if (!createSubmitting && customUploads === 0) {
            setCreateOpen(false);
            setContractSearch('');
            clearCaseDraft();
            if (!id) navigate('/cases');
          }
        }}
        mask={{ closable: false }}
        cancelButtonProps={{ disabled: createSubmitting }}
        onOk={() => createForm.submit()}
        okButtonProps={{ disabled: customUploads > 0 }}
        confirmLoading={createSubmitting}
        okText="确定"
        width={900}
        styles={{ body: { maxHeight: '65vh', overflowY: 'auto', paddingRight: 8 } }}
        destroyOnHidden
      >
        {error && <Alert type="error" title={error} />}
        <Form
          form={createForm}
          layout="vertical"
          scrollToFirstError={{ focus: true }}
          onFinish={handleCreate}
          disabled={createSubmitting || (!id && !canCreate) || (!!sourceTable && (!worksheet || !!worksheetError))}
        >
          {caseSaveError && !caseSaveError.atAttachments && <Alert type="error" showIcon title={caseSaveError.message} />}
          {worksheetError && <Alert type="error" title={worksheetError} />}
          {contractIntake.loading && <Alert type="info" title="正在读取合同签约日期和客户地区、电话…" />}
          {contractIntake.error && <Alert type="error" title={contractIntake.error} />}
          {!editingCase && <LinkedContractCase contractId={selectedUpstreamContractId} />}
          {!editingCase && canReadContracts && <Form.Item name="contractId" label="关联合同（已生效）" extra="选择后自动回填客户、合同编号、金额及签约日期、地区、电话；客户、合同编号、日期、地区和电话由关联业务维护，清除合同后可手工填写。已自动建档的合同请进入已有案件办理。">
              <Select showSearch filterOption={false} onSearch={setContractSearch} allowClear options={upstreamContracts.map(c=>({value:c.id,label:c.contractNo+' · '+c.title}))}
 />
            </Form.Item>}
            <Form.Item label="办理工作区">
            <Select
              aria-label="办理工作区"
              value={intakeWorkspaceId || undefined}
              disabled={!!sourceTable}
              options={workspaces.map((w) => ({ value: w.id, label: w.name }))}
              onChange={(value) => {
                setWorkspaceId(value);
                setDirectory(undefined);
                setEmployees([]);
                createForm.setFieldValue(['intakeData', 'handlingLawyer'], undefined);
                createForm.setFieldsValue({ branchId: undefined, lawyerId: undefined });
              }}
            />
          </Form.Item>
          <Row gutter={16}>
            <Col xs={24} md={12}>
              {customerSearchError && <Alert type="error" showIcon title="客户列表加载失败" description={customerSearchError}
                action={<Button onClick={() => setCustomerSearchRetry(value => value + 1)}>重试</Button>} />}
              <Form.Item name="customerId" label="客户" rules={[{ required: true, message: '请选择客户' }]}>
                <Select
                  aria-label="客户"
                  disabled={Boolean(linkedIntakeContractId)}
                  showSearch
                  optionFilterProp="label"
                  filterOption={false}
                  onSearch={setCustomerSearch}
                  loading={customerSearching}
                  searchValue={customerSearch}
                  onChange={() => setCustomerSearch('')}
                  popupRender={(menu) => (
                    <>
                      {menu}
                      {canCreateCustomer && (
                        <Button
                          type="link"
                          disabled={!customerSearch.trim()}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={openCustomerCreate}
                        >
                          新建客户{customerSearch.trim() ? '：' + customerSearch.trim() : '（先输入名称）'}
                        </Button>
                      )}
                    </>
                  )}
                  notFoundContent={customerSearching ? '正在搜索…' : customerSearchError ? '加载失败，请重试' : '没有匹配的可用客户'}
                  placeholder={canCreateCustomer ? '搜索已有客户，或输入名称新建' : '搜索已授权客户'}
                  options={[...(contractIntake.customer ? [contractIntake.customer] : []), ...customers.filter(c=>c.id!==contractIntake.customer?.id)].map(item=>({value:item.id,label:item.name}))}
                />
              </Form.Item>
            </Col>
            <Col xs={24} md={12}>
              <Form.Item
                name="lawyerId"
                label="主办律师"
                rules={[{ required: true, message: '请选择主办律师' }]}
              >
                <Select
                  aria-label="主办律师"
                  showSearch
                  optionFilterProp="label"
                  placeholder="请选择主办律师"
                  allowClear
                  options={employees.map((item) => ({ value: item.id, label: item.name }))}
                />
              </Form.Item>
            </Col>
            <Col xs={24} md={12}>
              <Form.Item name="caseType" label="案由" rules={[{ required: true, message: '请输入案由' }]}>
                <Input aria-label="案由" placeholder="如：合同纠纷" maxLength={100} />
              </Form.Item>
            </Col>
            {editingCase && <Col xs={24} md={12}>
              <Form.Item name="fee" label="费用">
                <InputNumber
                  aria-label="费用"
                  stringMode
                  min="0"
                  max="9999999999999999.99"
                  precision={2}
                  style={{ width: '100%' }}
                />
              </Form.Item>
            </Col>}
          </Row>
          <IntakeFields
            contractLinked={Boolean(linkedIntakeContractId)}
            creating={!editingCase}
            handlingLawyer={editingCase?.intakeData?.handlingLawyer}
            handlingLawyerName={editingCase?.handlingLawyerName}
            worksheetFields={worksheet?.fields}
            businessDepartment={editingCase
              ? <Form.Item label="所属业务部门">
                  <Input aria-label="所属业务部门" disabled value={editingCase.intakeData?.businessDepartment ||
                    directory?.organizations.find(o => o.id === editingCase.branchId)?.name || ''} />
                </Form.Item>
              : <Form.Item name="branchId" label="所属业务部门" rules={[{ required: true, message: '请选择所属业务部门' }]}>
                  <TreeSelect key={directory ? 'loaded' : 'loading'} aria-label="所属业务部门"
                    placeholder="搜索部门名称或组织路径" loading={!directory}
                    treeData={caseOrganizationTree(directory?.caseOrganizations ?? [])} treeNodeLabelProp="path"
                    treeDefaultExpandAll showSearch={{ treeNodeFilterProp: 'path' }}
                    notFoundContent="当前工作区没有可登记的部门" />
                </Form.Item>}
            departments={departments}
            employees={employees.map(e => ({ value: e.id, label: e.employeeNo ? e.name + ' · ' + e.employeeNo : e.name }))}
            createdAt={editingCase?.createdAt}
            updatedAt={editingCase?.updatedAt}
          />
          {worksheet && worksheet.fields.filter(f=>!f.options.businessKey).map(f=>
            <Form.Item key={f.id} name={['worksheetValues',f.id]}
              label={!editingCase && f.id === printField?.id ? '合同附件（打印版，供登记审批核对）' : f.name}
              initialValue={initialValues([f])[f.id]}
              rules={f.required ? [{required:true,message:'请填写'+f.name}] : []}>
              <FieldInput field={f} tableId={worksheet.table.id} directory={directory || {organizations:[],employees:[],teams:[],users:[]}}
                value={undefined} onChange={()=>undefined}
                pendingFileAssociation={!editingCase && f.id === printField?.id}
                onUploadingChange={uploading => setCustomUploads(count => count + (uploading ? 1 : -1))}/>
            </Form.Item>)}
          <ConflictCheck worksheetId={!editingCase ? sourceTable ?? undefined : undefined} key={screenRevision} id={editingCase?.id} linked={Boolean(linkedIntakeContractId)} />
          <div ref={attachmentSection}>
            <Divider titlePlacement="left">附件</Divider>
            {caseSaveError?.atAttachments && <Alert type="error" showIcon title={caseSaveError.message} />}
            <p style={{ color: '#666' }}>
              支持图片、PDF、Word、Excel等常用文件，总计不超过10MB。保存案件时一并上传。
            </p>
            {!editingCase && printField && <p>供登记审批核对的原件请上传到上方「合同附件（打印版）」。</p>}
          </div>
          {[...(editingCase ? ATTACHMENT_CATEGORIES : ['合同附件'].filter(c=>!worksheet || worksheet.fields.some(f=>f.options.businessKey==='files.'+c && !worksheet.access.readonly.includes(f.id)))), ...(attachments['其他附件']?.length ? ['其他附件'] : [])].map(
            (category) => (
              <Form.Item key={category} label={!editingCase && printField && category === '合同附件' ? '合同附件（盖章版）' : category}>
                <Upload
                  multiple
                  disabled={!canManageFiles || createSubmitting}
                  accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.rtf,.png,.jpg,.jpeg,.gif,.webp,.bmp,.tif,.tiff,.heic"
                  fileList={attachments[category] ?? []}
                  beforeUpload={(file, batch) => {
                    if (file.uid !== batch[0]?.uid) return Upload.LIST_IGNORE;
                    const existing = Object.values(attachments).flat().filter(item => item.originFileObj);
                    const valid = batch.every(item => item.size > 0 &&
                      /\.(pdf|docx?|xlsx?|pptx?|txt|csv|rtf|png|jpe?g|gif|webp|bmp|tiff?|heic)$/i.test(item.name));
                    if (!valid || existing.length + batch.length > 20 ||
                        [...existing, ...batch].reduce((sum, item) => sum + (item.size ?? 0), 0) > attachmentSizeLimit) {
                      message.error('请上传常用格式的非空文件，最多20个，合计不超过10MB');
                      return Upload.LIST_IGNORE;
                    }
                    setAttachments(previous => ({
                      ...previous,
                      [category]: [...(previous[category] ?? []), ...batch.map(item => ({
                        uid: item.uid, name: item.name, size: item.size, type: item.type, originFileObj: item,
                      }))],
                    }));
                    return Upload.LIST_IGNORE;
                  }}
                  onRemove={file => {
                    setAttachments(previous => ({
                      ...previous, [category]: (previous[category] ?? []).filter(item => item.uid !== file.uid),
                    }));
                    return false;
                  }}
                >
                  {category !== '其他附件' && <Button icon={<UploadOutlined />}>选择{!editingCase && printField && category === '合同附件' ? '已盖章合同' : category}</Button>}
                </Upload>
                {!canManageFiles && <span>需要案件文件管理权限</span>}
              </Form.Item>
            ),
          )}
          {editingCase && <Form.Item name="description" label="案情描述">
            <Input.TextArea rows={3} maxLength={1000} />
          </Form.Item>}
        </Form>
      </Modal>

      {/* 结案 */}
      <Modal
        title="结案"
        open={closeOpen}
        onCancel={() => setCloseOpen(false)}
        onOk={() => closeForm.submit()}
        confirmLoading={closeSubmitting}
        okText="结案"
        width={480}
        destroyOnHidden
      >
        <Form form={closeForm} layout="vertical" onFinish={handleClose}>
          <Form.Item name="result" label="案件结果">
            <Input.TextArea rows={2} maxLength={1000} placeholder="如：胜诉/调解成功/撤诉" />
          </Form.Item>
          <Form.Item name="satisfaction" label="满意度（1-5 分）">
            <InputNumber aria-label="满意度" min={1} max={5} precision={0} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 新建任务 */}
      <Modal
        title="新建任务"
        open={taskOpen}
        onCancel={() => setTaskOpen(false)}
        onOk={() => taskForm.submit()}
        confirmLoading={taskSubmitting}
        okText="确定"
        width={480}
        destroyOnHidden
      >
        <Form form={taskForm} layout="vertical" onFinish={handleCreateTask}>
          <Form.Item name="name" label="任务名称" rules={[{ required: true, message: '请输入任务名称' }]}>
            <Input aria-label="任务名称" maxLength={100} />
          </Form.Item>
          <Form.Item name="nodeType" label="节点类型" rules={[{ required: true, message: '请选择节点类型' }]}>
            <Select
              aria-label="节点类型"
              placeholder="选择案件阶段"
              virtual={false}
              options={TASK_NODE_TYPES.map((value) => ({ value, label: value }))}
            />
          </Form.Item>
          <Form.Item name="dueDate" label="截止日期">
            <DatePicker aria-label="截止日期" style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="remark" label="备注">
            <Input.TextArea rows={2} maxLength={500} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 新增沟通 */}
      <Modal
        title="新增沟通记录"
        open={commOpen}
        onCancel={() => setCommOpen(false)}
        onOk={() => commForm.submit()}
        confirmLoading={commSubmitting}
        okText="确定"
        width={480}
        destroyOnHidden
      >
        <Form form={commForm} layout="vertical" onFinish={handleCreateComm}>
          <Form.Item
            name="type"
            label="沟通方式"
            rules={[{ required: true, message: '请选择沟通方式' }]}
            initialValue="PHONE"
          >
            <Select
              aria-label="沟通方式"
              virtual={false}
              options={Object.entries(COMM_TYPES).map(([value, label]) => ({ value, label }))}
            />
          </Form.Item>
          <Form.Item name="content" label="内容" rules={[{ required: true, message: '请输入沟通内容' }]}>
            <Input.TextArea aria-label="沟通内容" rows={3} maxLength={2000} />
          </Form.Item>
          <Form.Item name="isKey" label="关键沟通" valuePropName="checked">
            <input type="checkbox" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 案件详情 */}
      <section aria-label="案件交付内容">
        {detail && (
          <h2>
            {detail.caseNo} {detail.title}
          </h2>
        )}
        {detailLoading && !detail && <div style={{ textAlign: 'center', color: '#999' }}>加载中...</div>}
        {detail && (
          <div>
            <Card size="small" title="基本信息" style={{ marginBottom: 16 }}>
              <Row gutter={[16, 8]}>
                <Col xs={24} sm={12} md={8}>
                  <strong>客户：</strong>
                  {detail.customerName ?? customerMap.get(detail.customerId) ?? detail.customerId}
                </Col>
                <Col xs={24} sm={12} md={8}>
                  <strong>主办律师：</strong>
                  {detail.lawyerId
                    ? (detail.lawyerName ?? employeeMap.get(detail.lawyerId) ?? detail.lawyerId)
                    : '-'}
                </Col>
                <Col xs={24} sm={12} md={8}>
                  <strong>案由：</strong>
                  {detail.caseType}
                </Col>
                <Col xs={24} sm={12} md={8}>
                  <strong>优先级：</strong>
                  <Tag color={PRIORITY_META[detail.priority]?.color}>
                    {PRIORITY_META[detail.priority]?.text ?? detail.priority}
                  </Tag>
                </Col>
                <Col xs={24} sm={12} md={8}>
                  <strong>状态：</strong>
                  <Tag color={STATUS_META[detail.status]?.color}>
                    {STATUS_META[detail.status]?.text ?? detail.status}
                  </Tag>
                </Col>
                <Col xs={24} sm={12} md={8}>
                  <strong>费用：</strong>¥{detail.fee}
                </Col>
                <Col xs={24} sm={12} md={8}>
                  <strong>可转介绍：</strong>
                  {detail.isReferrable ? '是' : '否'}
                </Col>
                <Col xs={24} sm={12} md={8}>
                  <strong>创建时间：</strong>
                  {dayjs(detail.createdAt).format('YYYY-MM-DD HH:mm')}
                </Col>
                {detail.closedAt && (
                  <Col xs={24} sm={12} md={8}>
                    <strong>结案时间：</strong>
                    {dayjs(detail.closedAt).format('YYYY-MM-DD HH:mm')}
                  </Col>
                )}
              </Row>
              {detail.description && (
                <p style={{ marginTop: 8 }}>
                  <strong>案情描述：</strong>
                  {detail.description}
                </p>
              )}
              {detail.result && (
                <p>
                  <strong>案件结果：</strong>
                  {detail.result}
                </p>
              )}
            </Card>

            <Card size="small" title="建档补充信息" style={{ marginBottom: 16 }}>
              <Row gutter={[16, 12]}>
                {INTAKE_FIELDS.map(([key, label, kind]) => (
                  <Col xs={24} md={12} key={key}>
                    <strong>{label}：</strong>
                    {intakeValue(detail, key, kind)}
                  </Col>
                ))}
                <Col xs={24} md={12}>
                  <strong>最近修改时间：</strong>
                  {detail.updatedAt ? dayjs(detail.updatedAt).format('YYYY-MM-DD HH:mm:ss') : '-'}
                </Col>
              </Row>
            </Card>
            <Card
              size="small"
              title={
                <Space>
                  任务进度
                  {canTask && !isTerminal && (
                    <Button type="link" size="small" icon={<PlusOutlined />} onClick={openCreateTask}>
                      新建任务
                    </Button>
                  )}
                </Space>
              }
              style={{ marginBottom: 16 }}
            >
              {detail.tasks && detail.tasks.length > 0 ? (
                <Timeline>
                  {detail.tasks.map((task: CaseTask) => (
                    <Timeline.Item
                      key={task.id}
                      color={
                        task.status === 'COMPLETED' ? 'green' : task.status === 'OVERDUE' ? 'red' : 'blue'
                      }
                    >
                      <p style={{ margin: 0 }}>
                        <strong>{task.name}</strong> <Tag>{task.nodeType}</Tag>{task.nodeType==='SOP'&&<Link to={'/sop/tasks/'+task.id}>查看历史SOP节点</Link>}{' '}
                        <Tag color={TASK_STATUS_META[task.status]?.color}>
                          {TASK_STATUS_META[task.status]?.text ?? task.status}
                        </Tag>
                        {canTask && task.nodeType !== 'SOP' && !isTerminal && task.status === 'PENDING' && (
                          <Button
                            type="link"
                            size="small"
                            onClick={() => void handleFlipTask(task, 'IN_PROGRESS')}
                          >
                            开始办理
                          </Button>
                        )}
                        {canTask && task.nodeType !== 'SOP' && !isTerminal && task.status === 'IN_PROGRESS' && (
                          <Button
                            type="link"
                            size="small"
                            onClick={() => void handleFlipTask(task, 'COMPLETED')}
                          >
                            完成
                          </Button>
                        )}
                      </p>
                      <p style={{ color: '#999', fontSize: 12, margin: 0 }}>
                        截止：{task.dueDate ? dayjs(task.dueDate).format('YYYY-MM-DD') : '无'}
                        {task.completedAt ? ` ｜ 完成：${dayjs(task.completedAt).format('YYYY-MM-DD')}` : ''}
                      </p>
                      {task.remark && <p style={{ color: '#999', fontSize: 12, margin: 0 }}>{task.remark}</p>}
                    </Timeline.Item>
                  ))}
                </Timeline>
              ) : (
                <p style={{ color: '#999' }}>暂无任务</p>
              )}
            </Card>

            <Card
              size="small"
              title={
                <Space>
                  沟通记录
                  {canCommunicate && !isTerminal && (
                    <Button type="link" size="small" icon={<MessageOutlined />} onClick={openCreateComm}>
                      新增沟通
                    </Button>
                  )}
                </Space>
              }
            >
              {detail.communications && detail.communications.length > 0 ? (
                <List
                  size="small"
                  dataSource={detail.communications}
                  renderItem={(comm: Communication) => (
                    <List.Item>
                      <div>
                        <Tag>{COMM_TYPES[comm.type] ?? comm.type}</Tag>
                        {comm.isKey && <Tag color="red">关键</Tag>}
                        <p style={{ margin: 0 }}>{comm.content}</p>
                        <p style={{ color: '#999', fontSize: 12, margin: 0 }}>
                          {dayjs(comm.createdAt).format('YYYY-MM-DD HH:mm')}
                        </p>
                      </div>
                    </List.Item>
                  )}
                />
              ) : (
                <p style={{ color: '#999' }}>暂无沟通记录</p>
              )}
            </Card>

            <Card
              size="small"
              title={
                <Space>
                  文件/证据
                  {canManageFiles && !isTerminal && (
                    <Button
                      type="link"
                      size="small"
                      icon={<UploadOutlined />}
                      loading={fileUploading}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      上传
                    </Button>
                  )}
                </Space>
              }
              style={{ marginBottom: 16 }}
            >
              <input
                ref={fileInputRef}
                type="file"
                style={{ display: 'none' }}
                onChange={handleFileSelected}
              />
              {canReadFiles ? (
                <List
                  size="small"
                  loading={filesLoading}
                  dataSource={files}
                  locale={{ emptyText: '暂无文件' }}
                  renderItem={(file) => (
                    <List.Item
                      actions={[
                        <FilePreviewButton key="preview" link name={file.fileName} url={`/api/v1/files/${file.id}/download`} />,
                        <Button
                          key="download"
                          type="link"
                          size="small"
                          icon={<DownloadOutlined />}
                          onClick={() => void handleDownloadFile(file)}
                        >
                          下载
                        </Button>,
                        ...(canManageFiles && !isTerminal
                          ? [
                              <Popconfirm
                                key="remove"
                                title="确认删除该文件？"
                                onConfirm={() => void handleRemoveFile(file)}
                              >
                                <Button type="link" size="small" danger icon={<DeleteOutlined />}>
                                  删除
                                </Button>
                              </Popconfirm>,
                            ]
                          : []),
                      ]}
                    >
                      <Space wrap>
                        <PaperClipOutlined />
                        <strong>{file.fileName}</strong>
                        {file.category && <Tag color="blue">{file.category}</Tag>}
                        <Tag>{file.fileType}</Tag>
                        <span style={{ color: '#999', fontSize: 12 }}>
                          {(file.fileSize / 1024).toFixed(1)} KB
                        </span>
                      </Space>
                      <p style={{ color: '#999', fontSize: 12, margin: 0 }}>
                        上传于 {dayjs(file.createdAt).format('YYYY-MM-DD HH:mm')}
                      </p>
                    </List.Item>
                  )}
                />
              ) : (
                <p>未授权查看材料</p>
              )}
            </Card>

            {canClose && !isTerminal && (
              <div style={{ textAlign: 'right', marginTop: 16 }}>
                <Button type="primary" icon={<CheckCircleOutlined />} onClick={() => openClose(detail)}>
                  结案
                </Button>
              </div>
            )}
          </div>
        )}
      </section>
      <Modal
        okText="确定"
        cancelText="取消"
        title="关联财务合同"
        open={!!binding}
        confirmLoading={bindingBusy}
        okButtonProps={{ disabled: !financeContractId || bindingBusy }}
        onCancel={() => {
          if (!bindingBusy) setBinding(undefined);
        }}
        onOk={async () => {
          if (!binding || !financeContractId) return;
          setBindingBusy(true);
          try {
            await integrationApi.bindCase(binding.id, {
              contractId: financeContractId,
              version: binding.version,
            });
            setBinding(undefined);
            await refreshCase();
            message.success('案件已关联财务合同');
          } catch {
            message.error('关联未完成，请检查合同客户、占用情况或记录版本');
          } finally {
            setBindingBusy(false);
          }
        }}
      >
        <p>
          案件 {binding?.caseNo}
          ：选择同一客户的合同。关联后，该合同的收款、开票和退款减免将统一显示此案件编号。
        </p>
        <Select
          style={{ width: '100%' }}
          showSearch
          optionFilterProp="label"
          placeholder="选择财务合同"
          value={financeContractId}
          onChange={setFinanceContractId}
          options={financeContracts.map((c) => ({ value: c.id, label: c.contractNo + ' / ' + c.title }))}
        />
      </Modal>
    </div>
  );
};
