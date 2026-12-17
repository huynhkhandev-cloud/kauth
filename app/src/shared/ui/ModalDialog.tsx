import { useEffect, useId, useRef, type ReactNode } from 'react'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { IconX } from '@/shared/ui/Icons.tsx'

interface ModalDialogProps {
  open: boolean
  title: string
  onClose: () => void
  hideCloseButton?: boolean
  wide?: boolean
  footer?: ReactNode
  children: ReactNode
}

export function ModalDialog({
  open,
  title,
  onClose,
  hideCloseButton = false,
  wide = false,
  footer,
  children,
}: ModalDialogProps) {
  const { t } = useI18n()
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) {
      dialog.showModal()
    } else if (!open && dialog.open) {
      dialog.close()
    }
  }, [open])

  if (!open) return null

  return (
    <dialog
      ref={ref}
      className={wide ? 'modal modal--wide' : 'modal'}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        if (!hideCloseButton) onClose()
      }}
    >
      <div className="modal-head">
        <h2 id={titleId}>{title}</h2>
        {!hideCloseButton && (
          <button
            type="button"
            className="db-trigger-btn"
            aria-label={t('close')}
            title={t('close')}
            onClick={onClose}
          >
            <IconX size={16} />
          </button>
        )}
      </div>
      <div className="modal-body">{children}</div>
      {footer && <div className="modal-foot">{footer}</div>}
    </dialog>
  )
}
