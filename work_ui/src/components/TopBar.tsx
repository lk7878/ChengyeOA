import { useEffect, useRef } from 'react'
import {BillingButton} from '../views/Billing'
import { Button } from './Button'
import { IconSpark, IconBook } from './icons'
import type { Account, ViewId } from '@/types'
import { ROLE_LABELS } from '@/types'
import { formatBalance, type LlmStatus } from '@/api/client'
import './TopBar.css'

export interface TopBarProps {
  title: string
  subtitle?: string
  onOpenExternal: (id: 'ai_assistant' | 'knowledge_base') => void
  onNavigate?: (v: ViewId) => void
  llm?: LlmStatus | null
  user: Account
  onLogout: () => void
  loggingOut?: boolean
  showBalance?: boolean
}

export function TopBar({
  title, subtitle, onOpenExternal, onNavigate, llm, user, onLogout, showBalance, loggingOut,
}: TopBarProps) {
  const accountMenu = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const close = (e: PointerEvent) => { if (accountMenu.current && !accountMenu.current.contains(e.target as Node)) accountMenu.current.open = false }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && accountMenu.current?.open) { accountMenu.current.open = false; accountMenu.current.querySelector('summary')?.focus() } }
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', escape) }
  }, [])
  const balanceText = llm
    ? (llm.balance.hidden
      ? '—'
      : (llm.balance.ok ? formatBalance(llm.balance.amount, llm.balance.currency) : (llm.balance.configured ? '查询失败' : '未配置')))
    : '…'
  const balanceTone = llm?.balance.ok && (llm.balance.amount ?? 0) < 20 ? 'low' : 'ok'

  return (
    <header className="wb-topbar">
      <div className="wb-topbar__title">
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
      </div>

      <div className="wb-topbar__actions">
        {showBalance ? (
          <div
            className="wb-topbar__balance"
            data-tone={balanceTone}
            title={llm?.balance.error || `CloseAI ${llm?.providerLabel || ''} · 主模型 ${llm?.defaultModel || ''}`}
          >
            <span className="wb-topbar__balanceLabel">余额</span>
            <span className="wb-topbar__balanceValue">{balanceText}</span>
          </div>
        ) : null}
        <Button
          variant="outline"
          onClick={() => onNavigate ? onNavigate('knowledge') : onOpenExternal('knowledge_base')}
          icon={<IconBook size={16} />}
        >
          知识库
        </Button>
        <Button
          variant="primary"
          onClick={() => onOpenExternal('ai_assistant')}
          icon={<IconSpark size={16} />}
        >
          AI 任务
        </Button>

        <BillingButton key={user.id}/>
        <details ref={accountMenu} className="wb-topbar__account"><summary aria-label="账号菜单"><span className="wb-topbar__avatar" aria-hidden>{user.displayName.slice(0,1)}</span><span>{user.displayName}</span><span aria-hidden>⌄</span></summary><div className="wb-topbar__user">
          <div className="wb-topbar__avatar" aria-hidden>
            {user.displayName.slice(0, 1)}
          </div>
          <div className="wb-topbar__userMeta">
            <div className="wb-topbar__userName">{user.displayName}</div>
            <div className="wb-topbar__userRole">
              {user.roles.map((r) => ROLE_LABELS[r]).join(' · ')}
            </div>
          </div>
          <button type="button" className="wb-topbar__logout" disabled={loggingOut} onClick={onLogout}>{loggingOut?'正在退出…':'退出'}</button>
        </div></details>
      </div>
    </header>
  )
}
