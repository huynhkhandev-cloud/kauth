import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { IconSearch } from '@/shared/ui/Icons.tsx'

export interface CommandEntry {
  id: string
  group: string
  label: string
  hint?: string
  keywords?: string
  icon: ReactNode
  onSelect: () => void
}

interface CommandMenuProps {
  open: boolean
  onClose: () => void
  entries: readonly CommandEntry[]
}

export function CommandMenu({ open, onClose, entries }: CommandMenuProps) {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (open && !dialog.open) {
      setQuery('')
      setSelectedIndex(0)
      dialog.showModal()
      window.requestAnimationFrame(() => inputRef.current?.focus())
    } else if (!open && dialog.open) {
      dialog.close()
    }
  }, [open])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return entries
    return entries.filter((entry) => {
      const haystack = `${entry.label} ${entry.group} ${entry.hint ?? ''} ${entry.keywords ?? ''}`.toLowerCase()
      return haystack.includes(needle)
    })
  }, [entries, query])

  const activeIndex = filtered.length === 0 ? -1 : Math.min(selectedIndex, filtered.length - 1)

  if (!open) return null

  const grouped: Array<{ group: string; items: Array<{ entry: CommandEntry; flatIndex: number }> }> = []
  filtered.forEach((entry, flatIndex) => {
    const existing = grouped.find((bucket) => bucket.group === entry.group)
    if (existing) {
      existing.items.push({ entry, flatIndex })
    } else {
      grouped.push({ group: entry.group, items: [{ entry, flatIndex }] })
    }
  })

  const runSelection = (entry: CommandEntry) => {
    onClose()
    entry.onSelect()
  }

  return (
    <dialog
      ref={dialogRef}
      className="db-cmd-dialog"
      aria-label={t('dbQuickJump')}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          onClose()
        }
      }}
    >
      <div className="db-cmd-input-wrap">
        <IconSearch size={16} className="db-nav-icon" />
        <input
          ref={inputRef}
          type="text"
          className="db-cmd-input"
          value={query}
          placeholder={t('dbQuickJumpPlaceholder')}
          aria-label={t('dbQuickJumpPlaceholder')}
          onChange={(event) => {
            setQuery(event.target.value)
            setSelectedIndex(0)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              if (filtered.length > 0) {
                setSelectedIndex((prev) => (prev + 1) % filtered.length)
              }
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              if (filtered.length > 0) {
                setSelectedIndex((prev) => (prev - 1 + filtered.length) % filtered.length)
              }
            } else if (event.key === 'Enter' && activeIndex >= 0) {
              event.preventDefault()
              runSelection(filtered[activeIndex])
            }
          }}
        />
        <span className="db-kbd">ESC</span>
      </div>

      {filtered.length === 0 ? (
        <div className="db-cmd-empty">{t('dbQuickJumpEmpty')}</div>
      ) : (
        <ul className="db-cmd-list" role="listbox">
          {grouped.map((bucket) => (
            <li key={bucket.group}>
              <div className="db-cmd-group">{bucket.group}</div>
              {bucket.items.map(({ entry, flatIndex }) => (
                <button
                  key={entry.id}
                  type="button"
                  role="option"
                  aria-selected={flatIndex === activeIndex}
                  className={
                    flatIndex === activeIndex
                      ? 'db-cmd-item db-cmd-item--selected'
                      : 'db-cmd-item'
                  }
                  onMouseEnter={() => setSelectedIndex(flatIndex)}
                  onClick={() => runSelection(entry)}
                >
                  <span className="db-cmd-item-left">
                    {entry.icon}
                    <span>{entry.label}</span>
                  </span>
                  {entry.hint && <span className="db-cmd-item-sub">{entry.hint}</span>}
                </button>
              ))}
            </li>
          ))}
        </ul>
      )}

      <div className="db-cmd-foot">
        <span className="db-cmd-hints">
          <span>↑↓</span>
          <span>↵</span>
        </span>
        <span>{t('brandFull')}</span>
      </div>
    </dialog>
  )
}
