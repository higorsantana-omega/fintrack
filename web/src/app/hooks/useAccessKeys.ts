import { useQuery } from '@tanstack/react-query'
import { accessKeysService } from '../services/accessKeysService'

export function useAccessKeys () {
  const { data, isInitialLoading, isError } = useQuery({
    queryKey: ['accessKeys'],
    queryFn: accessKeysService.getAll
  })

  return { accessKeys: data ?? [], isInitialLoading, isError }
}
