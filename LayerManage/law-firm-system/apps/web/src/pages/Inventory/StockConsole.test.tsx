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
