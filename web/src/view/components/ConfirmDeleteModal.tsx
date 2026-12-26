import { ReactNode } from 'react'
import { TrashIcon } from '@radix-ui/react-icons'
import { Modal } from './Modal'
import { Button } from './Button'

interface ConfirmDeleteModalProps {
  onConfirm(): void
  onClose(): void
  isLoading: boolean
  title: string
  description?: ReactNode
  modalTitle?: string
  confirmLabel?: string
}

export function ConfirmDeleteModal({ onClose, onConfirm, isLoading, title, description, modalTitle = 'Excluir', confirmLabel = 'Sim, desejo excluir' }: ConfirmDeleteModalProps) {
  return (
    <Modal open title={modalTitle} onClose={onClose}>
      <div className='flex flex-col items-center text-center gap-6'>
        <div className='w-[52px] h-[52px] rounded-full bg-red-50 flex items-center justify-center'>
          <TrashIcon className='w-6 h-6 text-red-900'/>
        </div>

        <p className='w-[180px] text-gray-800 tracking-[-0.5px] font-bold break-words'>{title}</p>
        {description && (
          <div className='tracking-[-0.5px] text-gray-800'>
            {description}
          </div>
        )}
      </div>

      <div className='mt-10 space-y-4'>
        <Button onClick={onConfirm} isLoading={isLoading} className='w-full' danger>{confirmLabel}</Button>
        <Button onClick={onClose} className='w-full' disabled={isLoading} ghost>Cancelar</Button>
      </div>
    </Modal>
  )
}