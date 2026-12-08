import {fireEvent,render,screen} from '@testing-library/react';
import {beforeEach,expect,test} from 'vitest';
import {MemoryRouter,useLocation} from 'react-router';
import {useAuthStore} from '@/stores/authStore';
import {HrEmployeeActions} from './HrPersonnelActions';
import type {RecordRow} from './types';
const row={id:'record',hrEmployeeId:'employee-unique',archived:false} as RecordRow;
function Location(){const location=useLocation();return <output data-testid="location">{location.pathname+location.search}</output>;}
beforeEach(()=>useAuthStore.setState({authorization:{userId:'admin',employeeId:null,isSystemSuperAdmin:true,isSystemAdmin:false,permissions:['employee.create','employee.read','employee.update','employee.leave'],menus:[],fieldCapabilities:{},validUntil:null,evaluatedAt:new Date().toISOString()}}));
test('selected HR employee opens that exact employee edit form',()=>{render(<MemoryRouter><HrEmployeeActions row={row} create/><Location/></MemoryRouter>);fireEvent.click(screen.getByRole('button',{name:'修改员工档案'}));expect(screen.getByTestId('location')).toHaveTextContent('/org/employees?action=edit&employee=employee-unique');});
test('HR actions explain selection requirement and creation opens the create form',()=>{render(<MemoryRouter><HrEmployeeActions create/><Location/></MemoryRouter>);expect(screen.getByRole('button',{name:'修改员工档案'})).toBeDisabled();expect(screen.getByRole('button',{name:'办理离职'})).toHaveAttribute('title','先勾选一名员工');fireEvent.click(screen.getByRole('button',{name:'新增员工'}));expect(screen.getByTestId('location')).toHaveTextContent('/org/employees?action=create');});
test('read-only users do not see create, edit or offboarding actions',()=>{const a=useAuthStore.getState().authorization!;useAuthStore.setState({authorization:{...a,isSystemSuperAdmin:false,permissions:['employee.read']}});render(<MemoryRouter><HrEmployeeActions row={row} create/></MemoryRouter>);expect(screen.queryByRole('button')).not.toBeInTheDocument();});
