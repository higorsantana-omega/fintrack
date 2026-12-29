function generateName(tamanho: number) {
  const characters = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let name = ''
  for (let i = 0; i < tamanho; i++) {
    name += characters[Math.floor(Math.random() * characters.length)]
  }
  return name
}

function generateEmail() {
  return `${generateName(8)}@example.com`
}

const KEY = /fintrack_[0-9a-f]{64}/
const ADDRESS = 'http://localhost:3000/mcp'
const CONNECTOR_NAME = 'fintrack - minhas finanças, gastos e contas'

function signUp() {
  cy.register('teste', generateEmail(), 'Red@Mod1')
  cy.get('nav').should('be.visible')
}

function openUserMenu() {
  cy.get('#user-menu').click()
}

function openKeysPage() {
  openUserMenu()
  cy.contains('[role="menuitem"]', 'Chaves de acesso').click()
  cy.location('pathname').should('eq', '/chaves')
}

function createKey(name: string) {
  cy.get('#access-key-new').click()
  cy.get('#accessKeyName').type(name)
  cy.get('#accessKeySubmit').click()
  return cy.get('[role="dialog"] #access-key-value').invoke('text').should('match', KEY)
}

// The QueryClient is not exposed, so it is read from React's tree.
function mutationData(win: Cypress.AUTWindow) {
  const root = win.document.getElementById('root')!
  const container = Object.entries(root).find(([name]) => name.startsWith('__reactContainer$'))![1]
  const fibers = [container.stateNode.current]

  while (fibers.length) {
    const fiber = fibers.pop()
    const client = fiber.memoizedProps?.client
    if (client) {
      return JSON.stringify(client.getMutationCache().getAll().map((mutation: { state: { data: unknown } }) => mutation.state.data))
    }
    fibers.push(...[fiber.child, fiber.sibling].filter(Boolean))
  }

  throw new Error('QueryClient not found')
}

function callMcp(key: string) {
  return cy.request({
    method: 'POST',
    url: ADDRESS,
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json, text/event-stream' },
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cypress', version: '1' } }
    },
    failOnStatusCode: false
  })
}

describe('Chaves de acesso', () => {
  it('creates a key from the menu, shows it once and keeps the steps on the page', () => {
    signUp()
    openKeysPage()
    cy.get('#access-keys-empty').should('contain', 'Uma chave deixa o Claude')

    createKey('Celular').then(key => {
      cy.get('[role="dialog"]')
        .should('contain', `Bearer ${key}`)
        .and('contain', `claude mcp add --transport http --scope user fintrack ${ADDRESS} --header "Authorization: Bearer ${key}"`)
        .and('contain', ADDRESS)
        .and('contain', CONNECTOR_NAME)
        .and('contain', 'Deixe esta janela aberta')
      cy.window().should(win => expect(mutationData(win)).to.contain(key))
      cy.contains('[role="dialog"] button', 'Fechar').click()

      cy.get('[role="dialog"]').should('not.exist')
      cy.get('body').should('not.contain', key)
      cy.window().should(win => expect(mutationData(win)).not.to.contain(key))
      cy.reload()
      cy.get('#access-keys-list').should('contain', 'Celular')
      cy.get('body').should('not.contain', key)
    })

    cy.get('#access-keys-list').should('contain', `Criada em ${new Intl.DateTimeFormat('pt-br').format(new Date())}`)
    cy.get('#access-keys-connect')
      .should('contain', ADDRESS)
      .and('contain', CONNECTOR_NAME)
      .and('contain', 'Add custom connector')
      .and('contain', 'Continue')
      .and('contain', 'Crie uma chave')
      .and('contain', 'se aparecer, em Connect')
      .and('contain', 'plano Free')
      .and('contain', 'Authorization: Bearer')
      .and('contain', 'Bearer SUA_CHAVE')
      .and('contain', `claude mcp add --transport http --scope user fintrack ${ADDRESS}`)
    cy.get('#access-keys-connect a').should('have.attr', 'href', 'https://claude.ai/customize/connectors')
    cy.contains('pode ver e apagar tudo')
    cy.contains('Team ou Enterprise')
  })

  it('refuses a blank name', () => {
    signUp()
    openKeysPage()

    cy.get('#access-key-new').click()
    cy.get('#accessKeyName').type('   ')
    cy.get('#accessKeySubmit').click()
    cy.get('[role="dialog"]').should('contain', 'Nome é obrigatório')
  })

  it('keeps the typed name when the creation fails', () => {
    signUp()
    openKeysPage()
    cy.intercept('POST', '**/access-keys', { statusCode: 500, body: {} })

    cy.get('#access-key-new').click()
    cy.get('#accessKeyName').type('Celular')
    cy.get('#accessKeySubmit').click()

    cy.contains('Erro ao criar a chave.')
    cy.get('#accessKeyName').should('have.value', 'Celular')
  })

  it('revokes a key after a confirmation', () => {
    signUp()
    openKeysPage()
    createKey('Notebook')
    cy.contains('[role="dialog"] button', 'Fechar').click()

    cy.contains('#access-keys-list li', 'Notebook').contains('button', 'Revogar').click()
    cy.get('[role="dialog"]').should('contain', 'Remova também o conector no Claude')
    cy.contains('[role="dialog"] button', 'Sim, desejo revogar').click()

    cy.contains('Chave revogada.')
    cy.get('#access-keys-empty').should('be.visible')
    cy.apiRequest('GET', '/access-keys').its('body').should('have.length', 0)
  })

  it('closes the confirmation as soon as the key is revoked, before the list reloads', () => {
    signUp()
    openKeysPage()
    createKey('Notebook')
    cy.contains('[role="dialog"] button', 'Fechar').click()
    cy.contains('#access-keys-list li', 'Notebook')
    cy.intercept('GET', '**/access-keys', request => {
      request.on('response', response => { response.setDelay(3000) })
    })

    cy.contains('#access-keys-list li', 'Notebook').contains('button', 'Revogar').click()
    cy.contains('[role="dialog"] button', 'Sim, desejo revogar').click()

    cy.get('[role="dialog"]', { timeout: 1000 }).should('not.exist')
    cy.get('#access-keys-empty', { timeout: 1000 }).should('be.visible')
    cy.contains('Chave revogada.')
  })

  // Needs the API's /mcp endpoint.
  it('opens /mcp with the new key until the key is revoked', () => {
    signUp()
    openKeysPage()

    createKey('Celular').then(key => {
      callMcp(key).its('status').should('eq', 200)

      cy.contains('[role="dialog"] button', 'Fechar').click()
      cy.contains('#access-keys-list li', 'Celular').contains('button', 'Revogar').click()
      cy.contains('[role="dialog"] button', 'Sim, desejo revogar').click()
      cy.contains('Chave revogada.')

      callMcp(key).its('status').should('eq', 401)
    })
  })

  it('hides the menu item while the onboarding is pending', () => {
    cy.visit('http://localhost:5173/register')
    cy.get('#name').type('teste')
    cy.get('#email').type(generateEmail())
    cy.get('#password').type('Red@Mod1')
    cy.get('button').contains('Criar conta').click()
    cy.location('pathname').should('eq', '/configuracao')

    openUserMenu()
    cy.contains('[role="menuitem"]', 'Sair')
    cy.contains('[role="menuitem"]', 'Chaves de acesso').should('not.exist')
  })

  it('shows the new balance when the person comes back to the Dashboard after a launch made elsewhere', () => {
    signUp()
    cy.createBankAccount('Nubank', 1000).then(bankAccountId => {
      cy.visit('http://localhost:5173/')
      cy.contains('Saldo total').parent().should('contain', '1.000,00')
      openKeysPage()

      cy.apiRequest('GET', '/categories').then(response => {
        const categories = response.body as unknown as { id: string, type: string }[]

        cy.apiRequest('POST', '/transactions', {
          bankAccountId,
          categoryId: categories.find(category => category.type === 'EXPENSE')!.id,
          name: 'Mercado',
          value: 45,
          date: new Date().toISOString(),
          type: 'EXPENSE'
        }).its('status').should('eq', 201)
      })

      cy.contains('nav a', 'Dashboard').click()
      cy.contains('Saldo total').parent().should('contain', '955,00')
    })
  })
})
