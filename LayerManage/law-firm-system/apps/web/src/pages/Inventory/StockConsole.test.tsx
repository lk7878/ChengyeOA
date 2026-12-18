import InventoryWorkspace from './InventoryWorkspace';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, test, vi } from 'vitest';
import StockConsole from './StockConsole';
const api=vi.hoisted(()=>({get:vi.fn(),post:vi.fn()}));
vi.mock('@/features/crm/BusinessWorkspacePage',()=>({default:()=> <div>旧表格编辑器</div>}));
vi.mock('./InventoryWorksheetPage',()=>({default:()=>null}));
vi.mock('./InventoryAnalyticsPage',()=>({default:()=>null}));
vi.mock('../approvals/visual/api',()=>({...api,errorText:(e:Error)=>e.message}));
const data={items:[{id:'i',code:'WP-1',name:'打印纸',specification:'A4',unit:'包',stock:'70'}],documents:[{id:'d',number:'PD-1',kind:'COUNT',status:'PENDING',version:1,reason:'盘点损耗',canReview:true,lines:[{itemId:'i',name:'打印纸',spec:'A4',unit:'包',book:'70',actual:'68',difference:'-2'}]}],movements:[],canManage:true,canReceive:true,canCount:true};
beforeEach(()=>{vi.clearAllMocks();api.get.mockImplementation((url:string)=>Promise.resolve(url==='/stock/bases'?[{id:'b',name:'耗材库存'}]:data));api.post.mockResolvedValue({});});
const mount=()=>render(<MemoryRouter initialEntries={['/inventory/control?base=b']}><StockConsole/></MemoryRouter>);
test('shows canonical stock, inventory actions and approval link',async()=>{mount();expect(await screen.findByText('WP-1')).toBeTruthy();expect(screen.getByText('70')).toBeTruthy();expect(screen.getByRole('button',{name:'采购入库'})).toBeTruthy();fireEvent.click(screen.getByRole('tab',{name:'入库单与盘点审核'}));expect(await screen.findByRole('button',{name:'审核盘点'})).toBeTruthy();});
test('review displays snapshot and submits decision with version once',async()=>{mount();await screen.findByText('WP-1');fireEvent.click(screen.getByRole('tab',{name:'入库单与盘点审核'}));fireEvent.click(await screen.findByRole('button',{name:'审核盘点'}));expect(await screen.findByText('-2')).toBeTruthy();fireEvent.change(screen.getByLabelText('审核意见'),{target:{value:'复核损耗属实'}});fireEvent.click(screen.getByRole('button',{name:'确 认'}));await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/stock/documents/d/review',{version:1,action:'APPROVE',note:'复核损耗属实'},expect.any(String)));});
test('hides forbidden write actions and reports failed loading',async()=>{api.get.mockImplementation((url:string)=>url==='/stock/bases'?Promise.resolve([{id:'b',name:'耗材库存'}]):Promise.reject(new Error('无权访问库存')));mount();expect(await screen.findByText('无权访问库存')).toBeTruthy();expect(screen.queryByRole('button',{name:'采购入库'})).toBeNull();});

test('default inventory entry stays in stock console after auto-selecting a base',async()=>{render(<MemoryRouter initialEntries={['/inventory/items']}><InventoryWorkspace/></MemoryRouter>);expect(await screen.findByText('WP-1')).toBeTruthy();expect(screen.getByRole('heading',{name:'耗材库存管理'})).toBeTruthy();expect(screen.queryByText('旧表格编辑器')).toBeNull();});

const shortcut = '找不到物品？新建物品档案';
const newItem = {id:'new',name:'中性笔',specification:'0.5mm',unit:'支',stock:'0',code:'WP-2'};
const fillItem = async () => {
  for (const [label,value] of [['物品名称','中性笔'],['规格','0.5mm'],['计量单位','支']]) {
    fireEvent.change(await screen.findByRole('textbox',{name:label}),{target:{value}});
  }
};

test('creating an item inside a receipt preserves entered values and does not post any stock until confirmed',async()=>{
  mount();
  fireEvent.click(await screen.findByRole('button',{name:'采购入库'}));
  fireEvent.change(await screen.findByLabelText('供应商'),{target:{value:'虚拟供应商'}});
  fireEvent.change(screen.getByLabelText('入库数量'),{target:{value:'20'}});
  fireEvent.change(screen.getByLabelText('单价'),{target:{value:'3'}});
  fireEvent.click(screen.getByRole('button',{name:shortcut}));
  await fillItem();
  api.post.mockRejectedValueOnce(new Error('物品已经存在')).mockResolvedValueOnce(newItem);
  fireEvent.click(screen.getByRole('button',{name:'建档并选用'}));
  expect(await screen.findByText('物品已经存在')).toBeTruthy();
  expect(screen.getByDisplayValue('中性笔')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'建档并选用'}));
  await screen.findByText('账面：0');
  expect(api.post).toHaveBeenCalledTimes(2);
  expect(api.post).toHaveBeenLastCalledWith('/stock/b/items',{kind:'OFFICE',minimumStock:0,name:'中性笔',specification:'0.5mm',unit:'支'},expect.any(String));
  expect(screen.getByDisplayValue('虚拟供应商')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'确 认'}));
  await waitFor(()=>expect(api.post).toHaveBeenLastCalledWith('/stock/b/documents',
    expect.objectContaining({kind:'RECEIPT',supplier:'虚拟供应商',lines:[{itemId:'new',quantity:20,price:3}]}),expect.any(String)));
  expect(api.post.mock.calls[2][2]).not.toEqual(api.post.mock.calls[1][2]);
});

test('standalone item creation only saves a zero-stock catalog entry',async()=>{
  mount();
  fireEvent.click(await screen.findByRole('button',{name:'新建物品档案'}));
  await fillItem();
  api.post.mockResolvedValueOnce(newItem);
  fireEvent.click(screen.getByRole('button',{name:'保存档案'}));
  await waitFor(()=>expect(api.post).toHaveBeenCalledTimes(1));
  expect(api.post.mock.calls[0][0]).toBe('/stock/b/items');
  expect(screen.queryByText('采购验收入库')).toBeNull();
});

test('a receiver without item management cannot open either creation entry',async()=>{
  api.get.mockImplementation((url:string)=>Promise.resolve(url==='/stock/bases'?[{id:'b',name:'耗材库存'}]:{...data,canManage:false}));
  mount();
  fireEvent.click(await screen.findByRole('button',{name:'采购入库'}));
  await screen.findByLabelText('供应商');
  expect(screen.queryByRole('button',{name:/新建物品档案/})).toBeNull();
});

test.each(['采购入库', '提交盘点'])('%s supports code search but displays only name, specification and unit', async action => {
  mount();
  expect(await screen.findByRole('separator', { name: '物品编码列宽' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: action }));
  const input = await screen.findByRole('combobox', { name: '物品1' });
  fireEvent.mouseDown(input);
  fireEvent.change(input, { target: { value: 'wp-1' } });
  fireEvent.click(await screen.findByText('打印纸 / A4 / 包'));
  expect(await screen.findByText('账面：70')).toBeInTheDocument();
  const dialog = screen.getByRole('dialog');
  expect(dialog).toHaveTextContent('打印纸 / A4 / 包');
  expect(dialog).not.toHaveTextContent('WP-1');
});

test('shows procurement, actual issues and the two count adjustments separately', async () => {
  api.get.mockImplementation(async (url:string) => url === '/stock/bases'
    ? [{id:'b',name:'耗材库存'}]
    : {...data,items:[{...data.items[0],received:'100',issued:'29',surplus:'2',shortage:'3',stock:'70'}]});
  mount();
  const row = (await screen.findByText('WP-1')).closest('tr')!;
  const cells = Array.from(row.querySelectorAll('td'), cell => cell.textContent);
  expect(cells.slice(1,10)).toEqual(['办公用品','0','A4','包','100','29','2','3','70']);
  for (const title of ['采购入库','实际领用','盘盈','盘亏','库存数量'])
    expect(screen.getAllByText(title).length).toBeGreaterThan(0);
});

test('custom supply form sends classification, warning threshold and optional design information',async()=>{
  mount();
  fireEvent.click(await screen.findByRole('button',{name:'新建物品档案'}));
  fireEvent.mouseDown(await screen.findByLabelText('物品类别'));
  fireEvent.click(await screen.findByText('定制物品'));
  await fillItem();
  fireEvent.change(await screen.findByLabelText('定制版本'),{target:{value:'2026版'}});
  fireEvent.change(screen.getByLabelText('库存预警数量'),{target:{value:'10'}});
  fireEvent.change(screen.getByLabelText('制作厂家'),{target:{value:'虚拟厂家'}});
  fireEvent.click(screen.getByRole('button',{name:'保存档案'}));
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/stock/b/items',expect.objectContaining({
    kind:'CUSTOMIZED',minimumStock:10,customVersion:'2026版',manufacturer:'虚拟厂家'
  }),expect.any(String)));
});
