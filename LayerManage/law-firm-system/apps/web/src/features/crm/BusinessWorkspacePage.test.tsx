import { render,screen,fireEvent } from '@testing-library/react';
import { expect,test,vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import BusinessWorkspacePage from './BusinessWorkspacePage';
vi.mock('@/features/navigation/menu-labels',()=>({useMenuLabels:()=>({sourceLabel:()=> '低值易耗品',sourcePath:()=> '行政中心'})}));
vi.mock('./CreateModuleBase',()=>({default:()=>null}));
vi.mock('@/pages/Workspaces',()=>({WorkspaceEditor:()=>null}));
vi.mock('../workspaces/api',()=>({get:async()=>({tables:[
  {id:'1',baseId:'b',inventoryKind:'OFFICE_REGISTER',inventoryManaged:true,name:'物品领用明细表'},
  {id:'2',baseId:'b',inventoryKind:'INVENTORY_REGISTER',inventoryManaged:true,name:'定制物品领用登记表'},
  {id:'3',baseId:'b',inventoryKind:'INVENTORY_SUMMARY',inventoryManaged:true,name:'定制物品领用统计'},
  {id:'4',baseId:'other',inventoryKind:'INVENTORY_REGISTER',inventoryManaged:false,name:'未接入的登记表'}
]})}));
test('only migrated custom worksheets move into the read-only history section and retain deep links', async()=>{
  render(<MemoryRouter initialEntries={['/inventory/items?worksheets=1']}><BusinessWorkspacePage source="INVENTORY_ITEMS"/></MemoryRouter>);
  expect(await screen.findByText('物品领用明细表')).toBeVisible();
  expect(screen.getByText('未接入的登记表')).toBeVisible();
  expect(screen.getByText('定制物品领用登记表')).not.toBeVisible();
  fireEvent.click(screen.getByText(/历史定制物品领用资料/));
  expect(screen.getByText('定制物品领用统计')).toBeVisible();
  expect(screen.getByText('定制物品领用登记表').closest('a')?.href).toContain('worksheets=1&base=b&table=2');
});
