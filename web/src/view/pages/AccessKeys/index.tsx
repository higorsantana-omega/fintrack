import { Plus } from 'lucide-react'
import { formatDate } from '../../../app/utils/formatDate'
import { Button } from '../../components/Button'
import { ConfirmDeleteModal } from '../../components/ConfirmDeleteModal'
import { Spinner } from '../../components/Spinner'
import { ConnectSteps } from './components/ConnectSteps'
import { NewAccessKeyModal } from './modals/NewAccessKeyModal'
import { useAccessKeysController } from './useAccessKeysController'

export function AccessKeys() {
  const {
    accessKeys,
    isLoading,
    isError,
    isNewKeyModalOpen,
    openNewKeyModal,
    closeNewKeyModal,
    keyToRevoke,
    askRevoke,
    cancelRevoke,
    confirmRevoke,
    isRevoking
  } = useAccessKeysController()

  return (
    <main className='flex-1 bg-gray-100 rounded-2xl p-4 md:p-8 grid grid-cols-1 lg:grid-cols-2 gap-8 content-start items-start'>
      <section className='space-y-4'>
        <header className='flex flex-wrap items-center justify-between gap-4'>
          <h1 className='text-2xl font-bold text-gray-800 tracking-[-0.5px]'>Chaves de acesso</h1>
          <Button id='access-key-new' className='h-10 gap-2 px-4' onClick={openNewKeyModal}>
            <Plus className='w-4 h-4' />
            Nova chave
          </Button>
        </header>

        <p className='text-sm text-gray-800'>
          Quem tiver a chave pode ver e apagar tudo da sua conta. Não envie para outra pessoa.
        </p>
        <p className='text-sm text-gray-800'>
          Em planos Team ou Enterprise do Claude, a organização inteira usaria a sua chave e veria as suas finanças.
        </p>

        {isLoading && (
          <div className='py-10 flex justify-center'>
            <Spinner className='w-10 h-10' />
          </div>
        )}

        {isError && (
          <p className='py-10 text-center text-red-900'>Erro ao carregar as chaves. Recarregue a página.</p>
        )}

        {!isLoading && !isError && accessKeys.length === 0 && (
          <p id='access-keys-empty' className='py-10 text-center text-gray-700'>
            Uma chave deixa o Claude lançar e consultar as suas finanças. Crie uma para conectar.
          </p>
        )}

        {accessKeys.length > 0 && (
          <ul id='access-keys-list' className='space-y-2'>
            {accessKeys.map(accessKey => (
              <li key={accessKey.id} className='bg-white rounded-2xl p-4 flex items-center justify-between gap-3'>
                <div className='min-w-0'>
                  <strong className='block break-words text-sm text-gray-800'>{accessKey.name}</strong>
                  <span className='text-xs text-gray-700'>Criada em {formatDate(new Date(accessKey.createdAt))}</span>
                </div>
                <Button
                  ghost
                  className='h-10 px-4 text-sm shrink-0'
                  aria-label={`Revogar a chave ${accessKey.name}`}
                  onClick={() => askRevoke(accessKey)}
                >
                  Revogar
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <ConnectSteps />

      {isNewKeyModalOpen && <NewAccessKeyModal onClose={closeNewKeyModal} />}

      {keyToRevoke && (
        <ConfirmDeleteModal
          modalTitle='Revogar chave'
          confirmLabel='Sim, desejo revogar'
          title={`Revogar a chave "${keyToRevoke.name}"?`}
          description='Ela para de funcionar na hora. Remova também o conector no Claude.'
          isLoading={isRevoking}
          onConfirm={confirmRevoke}
          onClose={cancelRevoke}
        />
      )}
    </main>
  )
}
