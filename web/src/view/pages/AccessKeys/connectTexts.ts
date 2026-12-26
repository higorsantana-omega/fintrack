// VITE_API_URL may be relative ("/api"), and Claude needs the absolute address.
const apiUrl = new URL(import.meta.env.VITE_API_URL, window.location.origin)

export const MCP_URL = `${apiUrl.href.replace(/\/$/, '')}/mcp`

export const CONNECTOR_NAME = 'fintrack - minhas finanças, gastos e contas'

export function getBearerValue(key: string) {
  return `Bearer ${key}`
}

export function getClaudeCodeCommand(key: string) {
  return `claude mcp add --transport http --scope user fintrack ${MCP_URL} --header "Authorization: ${getBearerValue(key)}"`
}
