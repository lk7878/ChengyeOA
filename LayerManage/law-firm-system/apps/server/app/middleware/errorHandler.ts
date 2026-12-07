import { randomUUID } from 'node:crypto';
import { MasterDataError } from '../domain/master-data/master-data-errors';
import { Context } from 'egg';
import { WorkflowError } from '../domain/workflow/schema';
import { CollaborationError } from '../application/collaboration/collaboration-policy';
import { ApprovalError } from '../domain/approval/approval-errors';
import { CaseError } from '../domain/case/case-errors';
import { PerformanceError } from '../domain/performance/performance-errors';
import { ContractError } from '../domain/contract/contract-errors';
import { CrmError } from '../domain/crm/lead-errors';
import { EventObservabilityUnavailableError } from '../domain/events/event-observability-errors';
import { FinanceError } from '../domain/finance/finance-errors';
import { SecurityError } from '../domain/security/security-errors';

type RequestError = Error & { status?: number; errors?: unknown; code?: unknown; meta?: { error?: unknown } };

export default () => async (ctx: Context, next: () => Promise<unknown>) => {
  try {
    await next();
  } catch (err: unknown) {
    const error: RequestError = err instanceof Error ? err : new Error(String(err));
    const caseField = error instanceof MasterDataError ? error.errors?.caseField : undefined;
    const isCaseCreation = ctx.method === 'POST' && ctx.path === '/api/v1/cases';
    if (isCaseCreation && (error instanceof MasterDataError || error instanceof WorkflowError ||
        error instanceof CollaborationError || error instanceof CaseError)) {
      const requestId = randomUUID();
      ctx.set('X-Request-Id', requestId);
      const field = caseField?.path ?? (error instanceof CollaborationError
        ? (error.errors as { fieldId?: unknown } | undefined)?.fieldId : undefined);
      const safeField = typeof field === 'string' && /^[\p{L}\p{N}_.:-]{1,160}$/u.test(field) ? field : 'unknown';
      const errorCode = error instanceof WorkflowError ? 'CASE_WORKFLOW_VALIDATION' : error.code;
      const code = /^[A-Z0-9_]{1,80}$/.test(errorCode) ? errorCode : error.name;
      ctx.logger.warn('case_create_rejected requestId=%s code=%s field=%s', requestId, code, safeField);
    }
    if (caseField && error instanceof MasterDataError) {
      ctx.status = error.status;
      ctx.body = { code: error.status, message: error.code, errors: { caseField }, timestamp: Date.now() };
      return;
    }
    if (error instanceof WorkflowError) {
      ctx.status = error.status;
      ctx.body = { code: error.status, message: error.message, errors: null };
      return;
    }
    if (error instanceof CollaborationError) {
      ctx.status = error.status;
      ctx.body = {
        code: error.status,
        message: error.code,
        errors: error.errors ?? null,
        timestamp: Date.now(),
      };
      return;
    }
    if (error instanceof EventObservabilityUnavailableError) {
      ctx.status = error.httpStatus;
      ctx.body = {
        code: error.httpStatus,
        message: error.code,
        errors: null,
        timestamp: Date.now(),
      };
      return;
    }
    if (error instanceof SecurityError) {
      ctx.status = error.httpStatus;
      ctx.body = {
        code: error.httpStatus,
        message: error.code,
        errors: error.details ?? null,
        timestamp: Date.now(),
      };
      return;
    }
    // SPEC-009 Task 10（R-10c）：CrmError 携带 .httpStatus（非 .status）——无本分支会落 500。
    // 映射只跟实例 httpStatus（绝不切换 code 字符串：VALIDATION_FAILED 实例可能携带 409）。
    if (error instanceof CrmError) {
      ctx.status = error.httpStatus;
      ctx.body = {
        code: error.httpStatus,
        message: error.code,
        errors: null,
        timestamp: Date.now(),
      };
      return;
    }
    // SPEC-010 Task 10：ContractError 与 CrmError 同构（code/httpStatus/message）——
    // 仿 CrmError 分支按实例 httpStatus 透传，不切换 code 字符串。
    if (error instanceof ContractError) {
      ctx.status = error.httpStatus;
      ctx.body = {
        code: error.httpStatus,
        message: error.code,
        errors: null,
        timestamp: Date.now(),
      };
      return;
    }
    // SPEC-011 Task 10：FinanceError 与 CrmError/ContractError 同构（code/httpStatus/message）——
    // 仿 ContractError 分支按实例 httpStatus 透传，不切换 code 字符串（EXCEEDED 双态：
    // create 400 / execute 409 由抛出方显式覆盖，此分支原样透传）。
    if (error instanceof FinanceError) {
      ctx.status = error.httpStatus;
      ctx.body = {
        code: error.httpStatus,
        message: error.code,
        errors: null,
        timestamp: Date.now(),
      };
      return;
    }
    // SPEC-013 Task 6：ApprovalError 与 CrmError/ContractError/FinanceError 同构
    // （code/httpStatus/message）——仿 FinanceError 分支按实例 httpStatus 透传，不切换 code 字符串。
    if (error instanceof ApprovalError) {
      ctx.status = error.httpStatus;
      ctx.body = {
        code: error.httpStatus,
        message: error.code,
        errors: null,
        timestamp: Date.now(),
      };
      return;
    }
    // SPEC-033 Task 3：CaseError 与 ApprovalError 同构（code/httpStatus/message）——
    // 仿 ApprovalError 分支按实例 httpStatus 透传，不切换 code 字符串（404/409 原样落地）。
    if (error instanceof CaseError) {
      ctx.status = error.httpStatus;
      ctx.body = {
        code: error.httpStatus,
        message: error.code,
        errors: null,
        timestamp: Date.now(),
      };
      return;
    }
    // SPEC-037 Task 3：PerformanceError 与 CaseError 同构（code/httpStatus/message）——
    // 仿 CaseError 分支按实例 httpStatus 透传，不切换 code 字符串（404/409 原样落地）。
    if (error instanceof PerformanceError) {
      ctx.status = error.httpStatus;
      ctx.body = {
        code: error.httpStatus,
        message: error.code,
        errors: null,
        timestamp: Date.now(),
      };
      return;
    }

    const expectedHttpError = typeof error.status === 'number' && error.status < 500;
    const status = expectedHttpError ? (error.status as number) : 500;
    const message = expectedHttpError
      ? error.message
      : process.env.NODE_ENV === 'development'
        ? error.message
        : 'INTERNAL_SERVER_ERROR';
    // Database codes are useful for diagnosing contention; never log query parameters or token values.
    const databaseCode =
      typeof error.code === 'string' && /^P[0-9]{4}$/.test(error.code) ? error.code : 'none';
    const detail = typeof error.meta?.error === 'string' ? error.meta.error : '';
    const transactionFailure =
      databaseCode !== 'P2028'
        ? 'none'
        : detail.includes('Unable to start a transaction')
          ? 'acquisition_timeout'
          : detail.includes('expired')
            ? 'expired'
            : 'other';
    ctx.logger.error(
      'Unhandled request error: %s databaseCode=%s transactionFailure=%s',
      error.name,
      databaseCode,
      transactionFailure,
    );
    ctx.status = status;
    ctx.body = {
      code: status,
      message,
      errors: expectedHttpError ? error.errors || null : null,
      timestamp: Date.now(),
    };
  }
};
