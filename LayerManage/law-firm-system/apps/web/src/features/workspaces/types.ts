export interface Option {
  label?: string;
  id: string;
  name: string;
  color?: string;
}
export interface Field extends Option {
  type: string;
  required: boolean;
  writable: boolean;
  queryable?: boolean;
  position: number;
  archived: boolean;
  defaultValue: unknown;
  options: {
    choices?: Option[];
    prospectAssignee?: boolean;
    assignmentOrganizationId?: string;
    targetTableId?: string;
    targetSource?: 'LEADS' | 'CHANNELS' | 'CASES';
    signingCustomer?: boolean;
    medicalRelation?:boolean; medicalAutofill?:string;
    primary?: boolean;
    helpText?: string;
    maskDisplay?: boolean;
    formula?: string;
    inventoryKey?: string;
    numberFormat?: 'CNY';
    datePrecision?: import('./date-precision').Precision;
    dateOnly?: boolean;
    dateMinute?: boolean;
    defaultNow?: boolean;
    nonnegativeInteger?: boolean;
    adminReview?: boolean;
    hrMasterKey?: string; hrChecklist?: boolean; hrWorkContact?: boolean; hrField?: boolean; hrSensitive?: boolean; hrPartialDate?: boolean; hrAge?: boolean;
    worksheetMasked?:boolean; conditionalField?:boolean;
    businessKey?: string;
    lifecycleKey?: string;
    businessSource?: string;
  };
}
export interface Filter {
  join?: 'and' | 'or';
  children?: Filter[];
  fieldId?: string;
  operator?: string;
  value?: unknown;
}
export interface ViewConfig {
  filter?: Filter;
  sorts?: { fieldId: string; direction: 'asc' | 'desc' }[];
  groupBy?: string[];
  visibleFields?: string[];
  colors?: Record<string, string>;
  datePrecision?: Record<string, import('./date-precision').Precision>;
  widths?: Record<string, number>;
  frozen?: number;
  rowHeight?: number;
  dateFieldId?: string;
  endDateFieldId?: string;
  colorFieldId?: string;
}
export interface View extends Option {
  type: string;
  shared: boolean;
  isDefault: boolean;
  ownerId: string;
  version: number;
  position: number;
  config: ViewConfig;
}
export interface DataTable extends Option {
  inventoryManaged?: boolean;
  hrLinked?: boolean;
  inventoryKind?: string | null;
  lifecycleKind?: string | null;
  canManage?: boolean;
  canDelete?: boolean;
  baseId?: string;
  source: string;
  position: number;
  schemaVersion: number;
  archived: boolean;
}
export interface Base extends Option {
  inventoryManaged?:boolean;
  moduleSource?: string | null;
  version: number;
  workspaceId: string;
}
export interface Workspace extends Option {
  tableLinks?: { baseId: string; baseName: string; id: string; name: string }[];
  organizationId: string;
  bases: Base[];
}
export interface Access {
  import?:boolean;
  add?:boolean; copy?:boolean; copyDisplayed?:boolean; automate?:boolean;
  level: number;
  canCreate: boolean;
  canManageAccess?: boolean;
  selfOnly: boolean;
  hidden: string[];
  readonly: string[];
  workspaceId: string;
}
export interface TableDetail {
  canDeleteRecords?: boolean;
  businessPermissions?:string[];
  canCreateBusiness?: boolean;
  table: DataTable;
  fields: Field[];
  views: View[];
  access: Access;
  preferredViewId?: string;
  userId: string;
  employeeId: string | null;
}
export interface RecordRow {
  officeRequestId?: string | null;
  hrEmployeeId?: string | null;
  archived?: boolean;
  refundApproved?: boolean;
  refundCorrectionWritable?: boolean;
  canDeleteOwnDraft?: boolean;
  cancelPaymentVersion?: number;
  archiveCancelledPaymentVersion?: number;
  paymentDeleteBlocked?: boolean;
  readonlyFields?: string[];
  lifecycle?: {caseId: string; caseNo: string; contractId: string | null};
  displayValues?: Record<string, string>;
  writable?: boolean;
  id: string;
  tableId: string;
  values: Record<string, unknown>;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  ownerId: string;
}
export interface QueryResult {
  records: RecordRow[];
  total: number;
  page: number;
  pageSize: number;
  groupsTruncated?: boolean;
  groups: { keys: unknown[]; count: number }[];
  schemaVersion: number;
}
export interface RecordDetail {
  record: RecordRow;
  revisions: {
    id: string;
    version: number;
    actorId: string;
    createdAt: string;
    changes: Record<string, { before: unknown; after: unknown }>;
  }[];
  comments: { id: string; actorId: string; content: string; createdAt: string }[];
}
export interface Directory {
  caseOrganizations?: (Option & { ancestors: Option[] })[];
  assignmentOrganizations?: (Option & {employees: Option[]})[];
  organizations: (Option & { label?: string })[];
  employees: (Option & { employeeNo?: string })[];
  teams: Option[];
  positions?: Option[];
  roles?: Option[];
  users: Option[];
}
export interface Member {
  id: string;
  principalType: string;
  principalId: string;
  role: string;
  canCreate: boolean;
  canManageAccess?: boolean;
  rowScope: string;
  hiddenFields: string[];
  readonlyFields: string[];
  version: number;
}
export const fieldNames: Record<string, string> = {
  AUTONUMBER: '自动编号',
  FORMULA: '公式（自动汇总）',
  TEXT: '文本',
  LONG_TEXT: '多行文本',
  NUMBER: '数字',
  CURRENCY: '金额',
  BOOLEAN: '勾选',
  DATE: '日期',
  DATETIME: '日期时间',
  SINGLE_SELECT: '单选',
  MULTI_SELECT: '多选',
  USER: '人员',
  ORGANIZATION: '组织',
  PHONE: '电话',
  URL: '链接',
  FILE: '附件',
  RELATION: '关联记录',
  CREATED_BY: '创建人',
  CREATED_AT: '创建时间',
  UPDATED_BY: '修改人',
  UPDATED_AT: '修改时间',
};
