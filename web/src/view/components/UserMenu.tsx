import { ExitIcon } from '@radix-ui/react-icons'
import { KeyRound } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { DropdownMenu } from './DropdownMenu'
import { useAuth } from '../../app/hooks/useAuth'

export function UserMenu () {
  const { signout, user } = useAuth()
  const navigate = useNavigate()

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        <button id='user-menu' type='button' aria-label='Menu do usuário' className='rounded-full focus-visible:ring-2 focus-visible:ring-teal-900'>
          <div className='bg-teal-50 border-teal-100 rounded-full w-12 h-12 flex justify-center items-center'>
            <span className='text-sm tracking-[-0.5px] text-teal-900 font-medium'>{user?.name.slice(0, 2)?.toUpperCase()}</span>
          </div>
        </button>
      </DropdownMenu.Trigger>

        <DropdownMenu.Content className='w-48'>
          {!user?.onboardingStep && (
            <DropdownMenu.Item
              onSelect={() => navigate('/chaves')}
              className='flex items-center justify-between'
            >
              Chaves de acesso
              <KeyRound className='w-4 h-4'/>
            </DropdownMenu.Item>
          )}
          <DropdownMenu.Item
            onSelect={() => signout()}
            className='flex items-center justify-between'
          >
            Sair
            <ExitIcon className='w-4 h-4'/>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
    </DropdownMenu.Root>
  )
}