export const supplyKinds = [
  {value:'OFFICE',label:'办公用品'},
  {value:'CUSTOMIZED',label:'定制物品'},
];
export const supplyLabel = (kind?: string) => kind === 'CUSTOMIZED' ? '定制物品' : '办公用品';
interface StockItem {
  kind?: string;
  name: string;
  specification: string;
  unit: string;
  code: string;
}

export function itemOption(item: StockItem, value: string) {
  const label = [item.kind==='CUSTOMIZED'?'定制物品':null,item.name, item.specification, item.unit].filter(Boolean).join(' / ');
  return { label, value, searchText: (label + ' ' + item.code).toLowerCase() };
}

export const itemSearch = {
  filterOption: (input: string, option?: ReturnType<typeof itemOption>) =>
    !!option?.searchText.includes(input.trim().toLowerCase()),
};
