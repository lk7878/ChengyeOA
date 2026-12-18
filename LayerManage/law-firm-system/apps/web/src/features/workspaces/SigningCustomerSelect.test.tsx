import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import SigningCustomerSelect from './SigningCustomerSelect';
import { get } from './api';

vi.mock('./api', () => ({ get: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

test('同名客资按来源表选择，提交对应记录标识', async () => {
  const onChange = vi.fn();
  const options = [{ value: 'a:1', label: '测试甲 · 美团客资表' }, { value: 'b:2', label: '测试甲 · 刘佳律师客资表' }];
  vi.mocked(get).mockResolvedValue(options);
  render(<SigningCustomerSelect tableId="sign" value={null} onChange={onChange} />);
  const input = screen.getByRole('combobox');
  fireEvent.mouseDown(input);
  fireEvent.change(input, { target: { value: '测试甲' } });
  fireEvent.click(await screen.findByText(options[1].label));
  expect(get).toHaveBeenCalledWith('/tables/sign/signing-customers?keyword=' + encodeURIComponent('测试甲'));
  expect(onChange).toHaveBeenCalledWith({ prospectRef: 'b:2', label: options[1].label });
});

test('未找到客资时可以单独填写姓名', async () => {
  const onChange = vi.fn();
  vi.mocked(get).mockResolvedValue([]);
  render(<SigningCustomerSelect tableId="sign" value={null} onChange={onChange} />);
  const input = screen.getByRole('combobox');
  fireEvent.mouseDown(input);
  fireEvent.change(input, { target: { value: '测试乙' } });
  fireEvent.click(await screen.findByText('仅填写姓名（不关联） · 测试乙'));
  expect(onChange).toHaveBeenCalledWith('测试乙');
});
