interface StockItem {
  name: string;
  specification: string;
  unit: string;
  code: string;
}

export function itemOption(item: StockItem, value: string) {
  const label = [item.name, item.specification, item.unit].join(' / ');
  return { label, value, searchText: (label + ' ' + item.code).toLowerCase() };
}

export const itemSearch = {
  filterOption: (input: string, option?: ReturnType<typeof itemOption>) =>
    !!option?.searchText.includes(input.trim().toLowerCase()),
};
