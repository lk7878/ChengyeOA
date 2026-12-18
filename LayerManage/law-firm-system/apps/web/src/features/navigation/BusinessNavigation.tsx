import { useState } from 'react';
import { Input, Tree } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { Link } from 'react-router';
import { defaultMenu, menuTree, useMenuStore } from './menu-store';
import { areas } from './catalog';
import type { DataNode } from 'antd/es/tree';

type Props = {
  area?: 'home' | 'apps' | 'analytics' | 'admin';
  paths: string[];
  current?: string;
  onNavigate: () => void;
};

export default function BusinessNavigation({ area = 'apps', paths, current, onNavigate }: Props) {
  const config = useMenuStore(s => s.config);
  const nodes = area === 'apps' ? (config?.nodes ?? defaultMenu()) : defaultMenu(area);
  const title = areas.find(item => item.id === area)!.title;
  const version = area === 'apps' ? (config?.version ?? 0) : 0;
  return <MenuDirectory key={area + '-' + version + '-' + paths.join('|')} title={title}
    items={menuTree(nodes, new Set(paths))} current={current} onNavigate={onNavigate} />;
}

function MenuDirectory({ items, title, current, onNavigate }: Pick<Props, 'current' | 'onNavigate'> & {
  items: ReturnType<typeof menuTree>;
  title: string;
}) {
  const [search, setSearch] = useState('');
  const term = search.trim().toLocaleLowerCase();
  // Search only the authorized tree. A matching group keeps its visible children.
  const convert = (nodes: typeof items, parentMatch = false): DataNode[] =>
    nodes.flatMap(node => {
      const matches = parentMatch || node.label.toLocaleLowerCase().includes(term);
      const children = convert(node.children, matches);
      if (!matches && !children.length) return [];
      return [{
        key: node.id,
        title: node.target
          ? <Link aria-current={current === node.target ? 'page' : undefined} to={node.target}
              onClick={onNavigate} title={node.label}>{node.label}</Link>
          : node.label,
        children,
      }];
    });
  const tree = convert(items);
  return <>
    {items.length > 0 && <Input className="oa-menu-search" prefix={<SearchOutlined aria-hidden="true" />}
      aria-label={'搜索' + title + '菜单'} placeholder="搜索菜单" allowClear value={search}
      onChange={e => setSearch(e.target.value)} onPressEnter={e => e.preventDefault()}
      onKeyDown={e => { if (e.key === 'Escape' && search) { e.stopPropagation(); setSearch(''); } }} />}
    {term && !tree.length && <p className="unified-muted" role="status">没有匹配的菜单</p>}
    <Tree key={term} aria-label={title + '菜单树'} blockNode defaultExpandAll
      expandAction="click" selectable={false} treeData={tree} />
  </>;
}
