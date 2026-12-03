import type { Directory } from '@/features/workspaces/types';

type DepartmentNode = {
  value: string;
  title: string;
  path: string;
  selectable: boolean;
  children: DepartmentNode[];
};

export function caseOrganizationTree(choices: NonNullable<Directory['caseOrganizations']>) {
  const allowed = new Set(choices.map(choice => choice.id));
  const nodes = new Map<string, DepartmentNode>();
  const roots: DepartmentNode[] = [];
  for (const choice of choices) {
    let siblings = roots;
    const names: string[] = [];
    for (const organization of [...choice.ancestors, choice]) {
      names.push(organization.name);
      let node = nodes.get(organization.id);
      if (!node) {
        node = { value: organization.id, title: organization.name, path: names.join(' / '),
          selectable: allowed.has(organization.id), children: [] };
        nodes.set(organization.id, node);
        siblings.push(node);
      }
      siblings = node.children;
    }
  }
  return roots;
}
