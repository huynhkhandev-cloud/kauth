import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { IconCheck, IconChevronDown, IconLock } from '@/shared/ui/Icons.tsx'

export interface SelectOption<T extends string = string> {
  value: T
  label: string
  description?: string
  icon?: ReactNode
}

interface SelectFieldProps<T extends string = string> {
  id?: string
  value: T
  options: readonly SelectOption<T>[]
  onChange: (value: T) => void
  disabled?: boolean
  placeholder?: string
  icon?: ReactNode
  placement?: 'auto' | 'down' | 'up'
  ariaLabel?: string
}

export function SelectField<T extends string = string>({
  id,
  value,
  options,
  onChange,
  disabled = false,
  placeholder,
  icon,
  placement = 'auto',
  ariaLabel,
}: SelectFieldProps<T>) {
  const listboxId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [openUp, setOpenUp] = useState(placement === 'up')
  const [highlightedIndex, setHighlightedIndex] = useState(0)

  const selectedIndex = options.findIndex((opt) => opt.value === value)
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  const openMenu = () => {
    if (disabled) return
    if (placement === 'auto' && triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect()
      const spaceBelow = window.innerHeight - rect.bottom
      const spaceAbove = rect.top
      setOpenUp(spaceBelow < 240 && spaceAbove > spaceBelow)
    } else {
      setOpenUp(placement === 'up')
    }
    setHighlightedIndex(selectedIndex >= 0 ? selectedIndex : 0)
    setOpen(true)
  }

  const toggleMenu = () => {
    if (open) {
      setOpen(false)
    } else {
      openMenu()
    }
  }

  const selectOption = (option: SelectOption<T>) => {
    onChange(option.value)
    setOpen(false)
    triggerRef.current?.focus()
  }

  return (
    <div ref={rootRef} className="cselect">
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        aria-label={ariaLabel}
        disabled={disabled}
        className={open ? 'cselect-trigger cselect-trigger--open' : 'cselect-trigger'}
        onClick={toggleMenu}
        onKeyDown={(event) => {
          if (disabled) return
          if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault()
            openMenu()
            return
          }
          if (!open) return
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            setHighlightedIndex((prev) => (options.length > 0 ? (prev + 1) % options.length : 0))
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            setHighlightedIndex((prev) =>
              options.length > 0 ? (prev - 1 + options.length) % options.length : 0,
            )
          } else if (event.key === 'Home') {
            event.preventDefault()
            setHighlightedIndex(0)
          } else if (event.key === 'End') {
            event.preventDefault()
            setHighlightedIndex(Math.max(0, options.length - 1))
          } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            const target = options[highlightedIndex]
            if (target) selectOption(target)
          } else if (event.key === 'Tab') {
            setOpen(false)
          }
        }}
      >
        <span className="cselect-trigger-left">
          {(selectedOption?.icon ?? icon) && (
            <span className="cselect-icon">{selectedOption?.icon ?? icon}</span>
          )}
          <span
            className={
              selectedOption ? 'cselect-value' : 'cselect-value cselect-value--placeholder'
            }
          >
            {selectedOption ? selectedOption.label : placeholder ?? '—'}
          </span>
        </span>
        <span className="cselect-chevron">
          {disabled ? <IconLock size={13} /> : <IconChevronDown size={15} />}
        </span>
      </button>

      {open && (
        <ul
          id={listboxId}
          role="listbox"
          className={openUp ? 'cselect-menu cselect-menu--up' : 'cselect-menu'}
        >
          {options.map((option, index) => {
            const isSelected = option.value === value
            const isHighlighted = index === highlightedIndex
            const optionClass = [
              'cselect-option',
              isHighlighted ? 'cselect-option--active' : '',
              isSelected ? 'cselect-option--selected' : '',
            ]
              .filter(Boolean)
              .join(' ')

            return (
              <li key={option.value} role="none">
                <button
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={optionClass}
                  onMouseEnter={() => setHighlightedIndex(index)}
                  onClick={() => selectOption(option)}
                >
                  <span className="cselect-option-main">
                    {option.icon && <span className="cselect-icon">{option.icon}</span>}
                    <span className="cselect-option-copy">
                      <span className="cselect-option-label">{option.label}</span>
                      {option.description && (
                        <span className="cselect-option-desc">{option.description}</span>
                      )}
                    </span>
                  </span>
                  {isSelected && (
                    <span className="cselect-check" aria-hidden="true">
                      <IconCheck size={12} />
                    </span>
                  )}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
