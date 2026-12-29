import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { USER, createTestClient } from './fixtures.js'

describe('useSession', () => {
  it('loads an unknown session once for all its readers, without a provider', async () => {
    const { auth, api } = createTestClient()
    const { useSession } = auth

    const Reader = () => {
      const { user, status } = useSession()

      return <p>{user ? user.email : status}</p>
    }

    const screen = await render(
      <>
        <Reader />
        <Reader />
      </>,
    )

    await expect.element(screen.getByText(USER.email).first()).toBeInTheDocument()
    expect(api.countOf('me')).toBe(1)
  })

  it('does not load a known session', async () => {
    const { auth, api } = createTestClient({}, { initialSession: { user: USER } })
    const { useSession } = auth

    const Reader = () => {
      return <p>{useSession().user?.email}</p>
    }

    await render(<Reader />)

    expect(api.fetchMock).not.toHaveBeenCalled()
  })

  it('does not re-render when only the sign-in form changes', async () => {
    const { auth } = createTestClient({}, { initialSession: null })
    const { useSession } = auth
    const onRender = vi.fn()

    const Reader = () => {
      onRender(useSession().status)

      return null
    }

    await render(<Reader />)

    const before = onRender.mock.calls.length

    await auth.signIn.magicLink({ email: 'a@b.com' })

    expect(onRender).toHaveBeenCalledTimes(before)
  })

  it('sends nothing during a server render', () => {
    const { auth, api } = createTestClient()
    const { useSession } = auth

    const Reader = () => {
      return <p>{useSession().status}</p>
    }

    expect(renderToString(<Reader />)).toBe('<p>unknown</p>')
    expect(api.fetchMock).not.toHaveBeenCalled()
  })
})
