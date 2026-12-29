import { Button } from '../../../../components/Button'
import { Input } from '../../../../components/Input'
import { Modal } from '../../../../components/Modal'
import { CopyField } from '../../components/CopyField'
import { CONNECTOR_NAME, getBearerValue, getClaudeCodeCommand, MCP_URL } from '../../connectTexts'
import { useNewAccessKeyModalController } from './useNewAccessKeyModalController'

interface NewAccessKeyModalProps {
  onClose(): void
}

export function NewAccessKeyModal({ onClose }: NewAccessKeyModalProps) {
  const { register, errors, handleSubmit, isLoading, createdKey } = useNewAccessKeyModalController()

  return (
    <Modal title={createdKey ? 'Chave criada' : 'Nova chave'} open onClose={onClose}>
      {!createdKey && (
        <form onSubmit={handleSubmit}>
          <Input
            id='accessKeyName'
            type='text'
            placeholder='Nome da chave (ex.: Celular)'
            error={errors.name?.message}
            {...register('name')}
          />

          <Button id='accessKeySubmit' type='submit' className='w-full mt-6' isLoading={isLoading}>
            Criar chave
          </Button>
        </form>
      )}

      {createdKey && (
        <div className='space-y-4'>
          <p className='text-sm text-gray-800'>Copie agora. A chave não aparece de novo. Deixe esta janela aberta até o Claude conectar.</p>
          <CopyField label='Endereço do servidor' value={MCP_URL} />
          <CopyField label='Nome do conector' value={CONNECTOR_NAME} />
          <CopyField id='access-key-value' label='Chave (Claude, opção API key)' value={createdKey.key} />
          <CopyField label='Valor do cabeçalho authorization' value={getBearerValue(createdKey.key)} />
          <CopyField label='Comando do Claude Code' value={getClaudeCodeCommand(createdKey.key)} />
          <Button className='w-full' onClick={onClose}>Fechar</Button>
        </div>
      )}
    </Modal>
  )
}
