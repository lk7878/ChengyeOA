import { PrismaClient } from '@prisma/client';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { enableStockLedger } from './enable-stock-ledger';

// Run after prisma migrate deploy with the ID of the administrator performing the upgrade.
// Only already-managed bases are upgraded. Each base is locked and upgraded atomically.
export async function upgradeUnifiedSupplies(db:PrismaClient,actorId:string) {
  if(!actorId || !(await new AuthorizationContextLoader(db).load(actorId)).isSystemSuperAdmin)
    throw new Error('需要有效的系统超级管理员 ID');
  const bases=await db.collabBase.findMany({where:{inventoryManaged:true},select:{id:true}});
  for(const base of bases) await enableStockLedger(db,base.id,actorId);
  return {upgradedBases:bases.length};
}

if(require.main===module) {
  const db=new PrismaClient();
  upgradeUnifiedSupplies(db,process.argv[2]).then(console.log).catch(e=>{
    console.error(e.message); process.exitCode=1;
  }).finally(()=>db.$disconnect());
}
