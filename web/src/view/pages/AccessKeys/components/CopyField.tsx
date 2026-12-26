import { Copy } from 'lucide-react'
import toast from 'react-hot-toast'

interface CopyFieldProps {
  id?: string
  label: string
  value: string
}

export function CopyField({ id, label, value }: CopyFieldProps) {
  async function copy() {
    try {
      // Undefined without HTTPS, so this also throws there.
      await navigator.clipboard.writeText(value)
      toast.success('Copiado.')
    } catch {
      toast.error('Não foi possível copiar. Selecione o texto e copie.')
    }
  }

  return (
    <div className='space-y-1'>
      <span className='block text-xs text-gray-700 tracking-[-0.5px]'>{label}</span>
      <div className='flex items-start gap-2 rounded-lg border border-gray-300 bg-white p-2'>
        <code id={id} className='flex-1 min-w-0 self-center select-all break-all text-xs text-gray-800'>
          {value}
        </code>
        <button
          type='button'
          aria-label={`Copiar ${label}`}
          onClick={copy}
          className='w-9 h-9 shrink-0 rounded-lg flex items-center justify-center text-gray-700 hover:bg-gray-100'
        >
          <Copy className='w-4 h-4' />
        </button>
      </div>
    </div>
  )
}
