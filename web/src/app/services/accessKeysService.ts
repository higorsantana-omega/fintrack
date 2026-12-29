import { AccessKey } from '../entities/AccessKey'
import { httpClient } from './httpClient'

export interface AccessKeyParams {
  name: string
}

// The full key only comes back from the creation.
export type CreatedAccessKey = AccessKey & { key: string }

export async function create(params: AccessKeyParams) {
  const { data } = await httpClient.post<CreatedAccessKey>('/access-keys', params)
  return data
}

export async function remove(accessKeyId: string) {
  await httpClient.delete(`/access-keys/${accessKeyId}`)
}

export async function getAll() {
  const { data } = await httpClient.get<AccessKey[]>('/access-keys')
  return data
}

export const accessKeysService = {
  create,
  remove,
  getAll
}
