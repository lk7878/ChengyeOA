import { AuthorizationContext } from '../authorization/authorization-service';
import { FieldProjectionService } from '../authorization/field-projection-service';
import { INTAKE_FIELDS, INTAKE_OPTIONS } from '../case/intake-contract';

export function editableCaseKey(key: string, actor?: AuthorizationContext) {
  if (key === 'intake.businessDepartment') return false;
  if (key === 'intake.customerPhone')
    return (
      !!actor &&
      new FieldProjectionService().fieldCapability(actor, 'customer', 'customer.phone', 'customer.read')
        .readLevel === 'READ'
    );
  return (
    ['title', 'caseType', 'priority', 'fee'].includes(key) ||
    INTAKE_FIELDS.some(
      ([name, , kind]) => name !== 'customerPhone' && key === 'intake.' + name && !kind.startsWith('formula'),
    )
  );
}

export function caseGridChoices(key: string) {
  if (key === 'priority')
    return [
      { id: 'LOW', name: '低' },
      { id: 'NORMAL', name: '普通' },
      { id: 'HIGH', name: '高' },
      { id: 'URGENT', name: '紧急' },
    ];
  const field = INTAKE_FIELDS.find(([name]) => key === 'intake.' + name);
  return field?.[2] === 'select' || field?.[2] === 'multi'
    ? INTAKE_OPTIONS[field[0]].map((name) => ({ id: name, name }))
    : undefined;
}
