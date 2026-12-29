import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { z } from 'zod'
import { accessKeysService } from '../../../../../app/services/accessKeysService'

const schema = z.object({
  name: z.string().trim().min(1, 'Nome é obrigatório')
})

type FormData = z.infer<typeof schema>

export function useNewAccessKeyModalController() {
  const {
    register,
    formState: { errors },
    handleSubmit: hookFormSubmit
  } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: { name: '' }
  })

  const queryClient = useQueryClient()
  const { data: createdKey, isLoading, mutateAsync } = useMutation(accessKeysService.create, {
    // The result holds the full key, so it leaves the cache with the window.
    cacheTime: 0
  })

  const handleSubmit = hookFormSubmit(async ({ name }) => {
    try {
      await mutateAsync({ name })
      queryClient.invalidateQueries({ queryKey: ['accessKeys'] })
    } catch {
      toast.error('Erro ao criar a chave.')
    }
  })

  return { register, errors, handleSubmit, isLoading, createdKey }
}
