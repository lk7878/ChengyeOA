import ExcelJS from 'exceljs';
import { PrismaClient } from '@prisma/client';
import { check } from '../../domain/workflow/schema';
import { AuthorizationContext } from '../authorization/authorization-service';
import { primaryOffice } from './scope';
import type { Structure } from './template';

export async function branchPayrollTemplate(
  db: PrismaClient,
  actor: AuthorizationContext,
  download: boolean,
) {
  check(actor.permissionCodes.includes('payroll.create'), '无权导入工资表', 403);
  const office = await primaryOffice(db, actor.employeeId);
  const p = office && (await db.branchProfile.findUnique({ where: { organizationId: office.id } }));
  const available = !!(p?.structure as unknown as Structure)?.rollout?.payroll;
  if (!download) return available;
  check(available, '本所未开通工资表模板', 403);
  const book = new ExcelJS.Workbook(),
    sheet = book.addWorksheet('工资表');
  sheet.addRow(['员工编号', '姓名', '基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资']);
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  sheet.getRow(1).eachCell((c) => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF18365A' } };
  });
  sheet.columns.forEach((col, i) => {
    col.width = 16;
    col.numFmt = i < 2 ? '@' : '#,##0.00';
  });
  for (let n = 2; n <= 201; n++) {
    sheet.getCell('F' + n).value = { formula: `IF(A${n}="","",ROUND(SUM(C${n}:E${n}),2))`, result: 0 };
    sheet.getCell('H' + n).value = { formula: `IF(A${n}="","",ROUND(F${n}-G${n},2))`, result: 0 };
  }
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  return Buffer.from(await book.xlsx.writeBuffer());
}
