import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { IconMoreHorizontal } from '@/shared/ui/Icons.tsx'

export interface RowActionItem {
  id: string
  label: string
  icon?: ReactNode
  tone?: 'default' | 'danger'
  dividerBefore?: boolean
  disabled?: boolean
  onSelect: () => void
}

interface RowActionMenuProps {
  label: string
  items: RowActionItem[]
  dropUp?: boolean
  disabled?: boolean
}

export function RowActionMenu({
  label,
  items,
  dropUp = false,
  disabled = false,
}: RowActionMenuProps) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const menuId = useId()

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  if (items.length === 0) return null

  return (
    <div ref={wrapRef} className={open ? 'dt-menu-wrap dt-menu-wrap--open' : 'dt-menu-wrap'}>
      <button
        type="button"
        className={open ? 'dt-menu-trigger dt-menu-trigger--open' : 'dt-menu-trigger'}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
      >
        <IconMoreHorizontal size={15} />
      </button>

      {open && (
        <div
          id={menuId}
          role="menu"
          className={dropUp ? 'dt-menu dt-menu--up' : 'dt-menu'}
        >
          {items.map((item) => (
            <div key={item.id}>
              {item.dividerBefore && <div className="dt-menu-divider" role="separator" />}
              <button
                type="button"
                role="menuitem"
                className={
                  item.tone === 'danger'
                    ? 'dt-menu-item dt-menu-item--danger'
                    : 'dt-menu-item'
                }
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false)
                  item.onSelect()
                }}
              >
                {item.icon && <span className="dt-menu-icon">{item.icon}</span>}
                <span>{item.label}</span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
