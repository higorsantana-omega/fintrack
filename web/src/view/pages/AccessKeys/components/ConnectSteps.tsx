import { CONNECTOR_NAME, getBearerValue, getClaudeCodeCommand, MCP_URL } from '../connectTexts'
import { CopyField } from './CopyField'

const KEY_PLACEHOLDER = 'SUA_CHAVE'

export function ConnectSteps() {
  return (
    <section id='access-keys-connect' className='space-y-4 text-sm text-gray-800'>
      <h2 className='text-lg font-bold tracking-[-0.5px]'>Como conectar</h2>

      <CopyField label='Endereço do servidor' value={MCP_URL} />
      <CopyField label='Nome do conector' value={CONNECTOR_NAME} />

      <h3 className='font-bold'>No Claude</h3>
      <p>
        Adicione o conector pelo Claude na web ou no Claude Desktop. Depois ele funciona também no celular.
      </p>
      <ol className='list-decimal pl-5 space-y-1'>
        <li>
          Abra os{' '}
          <a href='https://claude.ai/customize/connectors' target='_blank' rel='noreferrer' className='underline'>
            conectores do Claude
          </a>
          , clique em <strong>Add</strong> e depois em <strong>Add custom connector</strong>.
        </li>
        <li>Preencha o endereço acima (e o nome, se pedir) e clique em <strong>Continue</strong>.</li>
        <li>Crie uma chave nesta página, em <strong>Nova chave</strong>, e deixe a janela dela aberta até terminar.</li>
        <li>Escolha <strong>API key</strong> e cole só a chave.</li>
        <li>Em <strong>Send as</strong>, escolha <strong>Authorization: Bearer</strong>.</li>
        <li>Clique em <strong>Add</strong> e, se aparecer, em <strong>Connect</strong>.</li>
      </ol>
      <p>No plano Free, o Claude aceita só um conector personalizado.</p>

      <p>
        Sem a opção <strong>API key</strong>: escolha <strong>No sign-in</strong> e, em <strong>Request headers</strong> (se não aparecer, abra <strong>Advanced</strong>), crie o cabeçalho abaixo.
      </p>
      <CopyField label='Nome do cabeçalho' value='authorization' />
      <CopyField label='Valor do cabeçalho' value={getBearerValue(KEY_PLACEHOLDER)} />

      <h3 className='font-bold'>No Claude Code</h3>
      <CopyField label='Comando' value={getClaudeCodeCommand(KEY_PLACEHOLDER)} />
    </section>
  )
}
