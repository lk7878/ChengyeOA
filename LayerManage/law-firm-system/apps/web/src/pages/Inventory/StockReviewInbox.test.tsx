import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import StockReviewInbox from './StockReviewInbox';
const api=vi.hoisted(()=>({get:vi.fn(),post:vi.fn()}));
vi.mock('../approvals/visual/api',()=>({...api,errorText:(e:Error)=>e.message}));
test('assigned reviewer can review the exact stock count from office inbox without opening inventory tables',async()=>{
 api.get.mockResolvedValue([{id:'d',number:'PD-test',version:1,reason:'测试损耗',lines:[{itemId:'i',code:'WP-test',name:'打印纸',spec:'A4',unit:'包',book:'70',actual:'68',difference:'-2'}]}]);api.post.mockResolvedValue({});
 render(<StockReviewInbox/>);fireEvent.click(await screen.findByRole('button',{name:'核对盘点差异'}));expect(await screen.findByText('-2')).toBeTruthy();fireEvent.change(screen.getByLabelText('盘点审核意见'),{target:{value:'复核属实'}});fireEvent.click(screen.getByRole('button',{name:'通过并调整库存'}));await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/stock/documents/d/review',{version:1,action:'APPROVE',note:'复核属实'}));
});
