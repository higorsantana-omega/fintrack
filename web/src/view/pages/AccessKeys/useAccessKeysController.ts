import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { AccessKey } from '../../../app/entities/AccessKey'
import { useAccessKeys } from '../../../app/hooks/useAccessKeys'
import { accessKeysService } from '../../../app/services/accessKeysService'

export function useAccessKeysController() {
  const queryClient = useQueryClient()
  const { accessKeys, isInitialLoading, isError } = useAccessKeys()
  const [isNewKeyModalOpen, setIsNewKeyModalOpen] = useState(false)
  const [keyToRevoke, setKeyToRevoke] = useState<AccessKey | null>(null)
  const { isLoading: isRevoking, mutateAsync: removeKey } = useMutation(accessKeysService.remove)

  async function confirmRevoke() {
    if (!keyToRevoke) return

    try {
      await removeKey(keyToRevoke.id)
      // Drops the row now, so a slow reload leaves nothing to revoke twice.
      queryClient.setQueryData<AccessKey[]>(['accessKeys'], keys => keys?.filter(key => key.id !== keyToRevoke.id))
      queryClient.invalidateQueries({ queryKey: ['accessKeys'] })
      toast.success('Chave revogada.')
      setKeyToRevoke(null)
    } catch {
      toast.error('Erro ao revogar a chave.')
    }
  }

  return {
    accessKeys,
    isLoading: isInitialLoading,
    isError,
    isNewKeyModalOpen,
    openNewKeyModal: () => setIsNewKeyModalOpen(true),
    closeNewKeyModal: () => setIsNewKeyModalOpen(false),
    keyToRevoke,
    askRevoke: setKeyToRevoke,
    cancelRevoke: () => setKeyToRevoke(null),
    confirmRevoke,
    isRevoking
  }
}
