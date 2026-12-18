import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import InventoryAnalyticsPage from './InventoryAnalyticsPage';
import { inventoryApi } from '@/api/inventory';
import { downloadBlob } from '@/api/approval-materials';
import { useAuthStore } from '@/stores/authStore';
vi.mock('@/api/inventory',()=>({inventoryApi:{list:vi.fn(),export:vi.fn(),dashboard:vi.fn()}}));
vi.mock('@/api/approval-materials',()=>({downloadBlob:vi.fn()}));
beforeEach(()=>{
  useAuthStore.setState({hasPermission:()=>true});
  vi.mocked(inventoryApi.list).mockResolvedValue({code:200,message:'success',data:{total:1,list:[{id:'g',itemName:'档案袋',quantity:'10',count:1,unit:'—'}]}});
  vi.mocked(inventoryApi.export).mockResolvedValue({code:200,message:'success',data:{fileName:'统计.csv',csv:'物品,数量\n档案袋,10'}});
});
afterEach(()=>{cleanup();vi.resetAllMocks();});
test.each([['customized-statistics','CUSTOMIZED'],['office-statistics','OFFICE']])('statistics page %s queries worksheets, reapplies filters, resets and exports the same scope',async(section,kind)=>{
  render(<MemoryRouter initialEntries={['/inventory/'+section]}><InventoryAnalyticsPage/></MemoryRouter>);
  await screen.findByText('档案袋');
  expect(inventoryApi.list).toHaveBeenLastCalledWith(expect.objectContaining({view:'worksheet-statistics',kind}));
  expect(screen.queryByRole('link',{name:'档案袋'})).toBeNull();
  fireEvent.change(screen.getByLabelText('物品查询'),{target:{value:'张三'}});
  fireEvent.change(screen.getByLabelText('开始日期'),{target:{value:'2026-11-05'}});
  fireEvent.click(screen.getByRole('button',{name:/查\s*询/}));
  await waitFor(()=>expect(inventoryApi.list).toHaveBeenLastCalledWith(expect.objectContaining({keyword:'张三',from:'2026-11-05'})));
  const count=vi.mocked(inventoryApi.list).mock.calls.length;
  fireEvent.click(screen.getByRole('button',{name:/查\s*询/}));
  await waitFor(()=>expect(vi.mocked(inventoryApi.list).mock.calls.length).toBeGreaterThan(count));
  fireEvent.click(screen.getByRole('button',{name:'导出当前筛选'}));
  await waitFor(()=>expect(downloadBlob).toHaveBeenCalled());
  expect(inventoryApi.export).toHaveBeenLastCalledWith(expect.objectContaining({view:'worksheet-statistics',kind,keyword:'张三',from:'2026-11-05'}));
  fireEvent.click(screen.getByRole('button',{name:/重\s*置/}));
  await waitFor(()=>expect(inventoryApi.list).toHaveBeenLastCalledWith(expect.not.objectContaining({keyword:'张三'})));
  expect(screen.getByLabelText('物品查询')).toHaveValue('');
});

test.each(['office-statistics','dashboard'])('%s shows recipients and keeps stock codes in an optional column',async section=>{
  const item={id:'summary',itemName:'固体胶',itemId:'stock',baseId:'base',code:'WP-test-long-code',specification:'无',employeeName:'虚拟员工',organizationPath:'总所 / 行政部',unit:'个',quantity:'3',count:1};
  vi.mocked(inventoryApi.list).mockResolvedValue({code:200,message:'success',data:{list:[item],total:1}});
  vi.mocked(inventoryApi.dashboard).mockResolvedValue({code:200,message:'success',data:{itemCount:1,inboundCount:1,outboundCount:1,lowStockCount:0,top:[item]}});
  render(<MemoryRouter initialEntries={['/inventory/'+section]}><InventoryAnalyticsPage/></MemoryRouter>);
  const link=await screen.findByRole('link',{name:'固体胶'});
  expect(link).toHaveAttribute('title','物品编码：'+item.code);
  expect(screen.getByText(item.employeeName)).toBeVisible();
  expect(screen.getByText(item.organizationPath)).toBeVisible();
  expect(screen.queryByText(item.code)).toBeNull();
  fireEvent.click(screen.getByRole('checkbox',{name:'显示物品编码'}));
  expect(screen.getByText(item.code)).toBeVisible();
  fireEvent.click(screen.getByRole('checkbox',{name:'显示物品编码'}));
  expect(screen.queryByText(item.code)).toBeNull();
});

test('custom statistics can switch to both kinds without losing the original default on reset',async()=>{
  render(<MemoryRouter initialEntries={['/inventory/customized-statistics']}><InventoryAnalyticsPage/></MemoryRouter>);
  await screen.findByText('档案袋');
  fireEvent.mouseDown(screen.getByLabelText('物品类型筛选'));
  fireEvent.click(await screen.findByText('全部物品'));
  fireEvent.click(screen.getByRole('button',{name:/查\s*询/}));
  await waitFor(()=>expect(inventoryApi.list).toHaveBeenLastCalledWith({page:1,pageSize:20,view:'worksheet-statistics'}));
  expect(screen.getByRole('heading',{name:'全部物品领用统计'})).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:/重\s*置/}));
  await waitFor(()=>expect(inventoryApi.list).toHaveBeenLastCalledWith(expect.objectContaining({kind:'CUSTOMIZED'})));
});
