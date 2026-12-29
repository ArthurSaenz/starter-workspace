import { StrictMode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { AuthFormContainer, AuthProvider, AuthVerifyContainer, RequireAuthContainer, UserMenuContainer } from '../index.js'
import type { AuthClient, AuthFormContainerProps, AuthFormRenderProps } from '../types.js'
import {
  USER,
  createTestClient,
  deferred,
  errorResponse,
  flush,
  okResponse,
  unauthorized,
} from './fixtures.js'
import type { TestUser } from './fixtures.js'

const SIGNED_IN = { initialSession: { user: USER } }
const SIGNED_OUT = { initialSession: null }

describe('authFormContainer', () => {
  it('resolves an unknown session', async () => {
    const { auth, api } = createTestClient({ me: deferred().handler })

    const screen = await render(
      <AuthProvider client={auth}>
        <AuthFormContainer
          onAuthenticated={vi.fn()}
          render={(props) => {
            return <div data-testid="form">{props.status}</div>
          }}
        />
      </AuthProvider>,
    )

    await expect.element(screen.getByTestId('form')).toHaveTextContent('unknown')
    expect(api.countOf('me')).toBe(1)
  })

  it('hands an authenticated visitor the safe target once', async () => {
    const onAuthenticated = vi.fn()
    const { auth } = createTestClient({}, SIGNED_IN)

    // A fresh inline callback per render is what hosts write; it must not re-fire the hand-off.
    const tree = () => {
      return (
        <AuthProvider client={auth}>
          <AuthFormContainer
            redirectTo="//evil.com"
            onAuthenticated={(target) => {
              onAuthenticated(target)
            }}
            render={() => {
              return <div data-testid="form" />
            }}
          />
        </AuthProvider>
      )
    }

    const screen = await render(tree())

    await screen.rerender(tree())

    expect(onAuthenticated).toHaveBeenCalledOnce()
    expect(onAuthenticated).toHaveBeenCalledWith('/')
  })

  it('submits with the safe target and exposes the sent state', async () => {
    const { auth, api } = createTestClient({}, SIGNED_OUT)

    const screen = await render(
      <AuthProvider client={auth}>
        <AuthFormContainer
          redirectTo="/chat/1"
          onAuthenticated={vi.fn()}
          render={(props) => {
            return (
              <div>
                <button
                  type="button"
                  onClick={() => {
                    void props.onSubmit({ email: 'A@B.com' })
                  }}
                >
                  send
                </button>
                <button type="button" onClick={props.onUseDifferentEmail}>
                  reset
                </button>
                <span data-testid="sent">{props.sentToEmail ?? 'none'}</span>
              </div>
            )
          }}
        />
      </AuthProvider>,
    )

    await screen.getByRole('button', { name: 'send' }).click()
    await expect.element(screen.getByTestId('sent')).toHaveTextContent('a@b.com')
    expect(api.bodyOf('requestMagicLink')).toEqual({ email: 'a@b.com', redirectTo: '/chat/1' })

    await screen.getByRole('button', { name: 'reset' }).click()
    await expect.element(screen.getByTestId('sent')).toHaveTextContent('none')
  })

  const renderFormProps = async (client: AuthClient<TestUser>, props: Partial<AuthFormContainerProps> = {}) => {
    const seen: AuthFormRenderProps[] = []

    await render(
      <AuthProvider client={client}>
        <AuthFormContainer
          onAuthenticated={vi.fn()}
          render={(renderProps) => {
            seen.push(renderProps)

            return <div data-testid="form" />
          }}
          {...props}
        />
      </AuthProvider>,
    )

    return seen
  }

  it('gives the host the error to word by its code', async () => {
    const { auth } = createTestClient(
      {
        requestMagicLink: () => {
          return errorResponse(429, { type: 'RATE_LIMITED' })
        },
      },
      SIGNED_OUT,
    )

    const seen = await renderFormProps(auth)
    const result = await seen.at(-1)!.onSubmit({ email: 'a@b.com' })

    expect(result.error?.code).toBe('RATE_LIMITED')

    await vi.waitFor(() => {
      expect(seen.at(-1)?.error?.code).toBe('RATE_LIMITED')
    })
  })

  it('renders google: null and authError: null when Google is off', async () => {
    const seen = await renderFormProps(createTestClient({}, SIGNED_OUT).auth)

    expect(seen.at(-1)).toMatchObject({ google: null, authError: null })
  })

  it('onStart starts Google with the safe target', async () => {
    const navigate = vi.fn()
    const { auth } = createTestClient({}, { ...SIGNED_OUT, google: true, navigate })

    const inApp = await renderFormProps(auth, { redirectTo: '/trips' })
    const offSite = await renderFormProps(auth, { redirectTo: '//evil.com' })

    inApp.at(-1)?.google?.onStart()
    offSite.at(-1)?.google?.onStart()

    expect(navigate.mock.calls).toEqual([
      ['/api/v1/auth/google/start?redirectTo=%2Ftrips'],
      ['/api/v1/auth/google/start'],
    ])
  })

  it('passes a known authError through and drops an unknown one', async () => {
    const { auth } = createTestClient({}, SIGNED_OUT)

    expect((await renderFormProps(auth, { authError: 'not_allowed' })).at(-1)?.authError).toBe('not_allowed')
    expect((await renderFormProps(auth, { authError: 'nope' })).at(-1)?.authError).toBeNull()
  })
})

describe('authVerifyContainer', () => {
  const renderVerify = (token: string | undefined, client: AuthClient<TestUser>, onVerified = vi.fn()) => {
    return render(
      <AuthProvider client={client}>
        <AuthVerifyContainer
          token={token}
          redirectTo="/fallback"
          onVerified={onVerified}
          render={(state) => {
            return <div data-testid="verify">{`${state.status}:${state.error?.code ?? 'none'}`}</div>
          }}
        />
      </AuthProvider>,
    )
  }

  it('errors without a code when the page has no token', async () => {
    const { auth, api } = createTestClient()
    const screen = await renderVerify(undefined, auth)

    await expect.element(screen.getByTestId('verify')).toHaveTextContent('error:none')
    expect(api.fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    [
      'a refused link',
      {
        verifyMagicLink: () => {
          return errorResponse(401, { type: 'INVALID_OR_EXPIRED_TOKEN' })
        },
      },
      'error:INVALID_OR_EXPIRED_TOKEN',
    ],
    ['an accepted link without a session', { me: unauthorized }, 'error:SESSION_UNAVAILABLE'],
  ])('tells the host about %s', async (_label, overrides, text) => {
    const screen = await renderVerify('t', createTestClient(overrides).auth)

    await expect.element(screen.getByTestId('verify')).toHaveTextContent(text)
  })

  it('hands over the target of the server, or its own when the server sent none', async () => {
    const fromServer = vi.fn()
    const fallback = vi.fn()

    await renderVerify('t', createTestClient().auth, fromServer)

    await renderVerify(
      't',
      createTestClient({
        verifyMagicLink: () => {
          return okResponse({ ok: true })
        },
      }).auth,
      fallback,
    )

    await vi.waitFor(() => {
      expect(fromServer).toHaveBeenCalledWith('/chat')
      expect(fallback).toHaveBeenCalledWith('/fallback')
    })
  })

  it('spends the single-use token once under StrictMode', async () => {
    const onVerified = vi.fn()
    const { auth, api } = createTestClient()

    await render(
      <StrictMode>
        <AuthProvider client={auth}>
          <AuthVerifyContainer
            token="good"
            onVerified={onVerified}
            render={() => {
              return null
            }}
          />
        </AuthProvider>
      </StrictMode>,
    )

    await vi.waitFor(() => {
      expect(onVerified).toHaveBeenCalledWith('/chat')
    })

    expect([api.countOf('verifyMagicLink'), api.countOf('me')]).toEqual([1, 1])
  })

  it('does not hand off a verify that resolves after the page unmounted', async () => {
    const onVerified = vi.fn()
    const link = deferred()
    const { auth, api } = createTestClient({ verifyMagicLink: link.handler })
    const screen = await renderVerify('good', auth, onVerified)

    await vi.waitFor(() => {
      expect(api.countOf('verifyMagicLink')).toBe(1)
    })

    await screen.unmount()
    link.resolve(okResponse({ ok: true, redirectTo: '/chat' }))

    await vi.waitFor(() => {
      expect(api.countOf('me')).toBe(1)
    })

    await flush()
    expect(onVerified).not.toHaveBeenCalled()
  })
})

describe('userMenuContainer', () => {
  const renderMenu = (client: AuthClient<TestUser>, onSignedOut = vi.fn()) => {
    return render(
      <AuthProvider client={client}>
        <UserMenuContainer<TestUser>
          onSignedOut={onSignedOut}
          render={(props) => {
            return (
              <button
                type="button"
                onClick={() => {
                  return void props.onSignOut()
                }}
              >
                {props.user.email}
              </button>
            )
          }}
        />
      </AuthProvider>,
    )
  }

  it('renders nothing when signed out', async () => {
    const screen = await renderMenu(createTestClient({}, SIGNED_OUT).auth)

    expect(screen.container.querySelector('button')).toBeNull()
  })

  it('signs out, then calls onSignedOut', async () => {
    const onSignedOut = vi.fn()
    const { auth, api } = createTestClient({}, SIGNED_IN)
    const screen = await renderMenu(auth, onSignedOut)

    await screen.getByRole('button', { name: USER.email }).click()

    await vi.waitFor(() => {
      expect(onSignedOut).toHaveBeenCalledOnce()
    })

    expect(api.countOf('logout')).toBe(1)
    expect(screen.container.querySelector('button')).toBeNull()
  })
})

describe('requireAuthContainer', () => {
  interface GuardOptions {
    onUnauthenticated?: () => void
    onSignedOut?: () => void
    hasAccess?: (user: TestUser) => boolean
    hasDeniedSlot?: boolean
  }

  const renderGuard = (client: AuthClient<TestUser>, options: GuardOptions = {}) => {
    const { hasDeniedSlot = true } = options

    return render(
      <AuthProvider client={client}>
        <RequireAuthContainer<TestUser>
          onUnauthenticated={options.onUnauthenticated ?? vi.fn()}
          onSignedOut={options.onSignedOut ?? vi.fn()}
          fallback={<div data-testid="fallback" />}
          hasAccess={options.hasAccess}
          renderDenied={
            hasDeniedSlot
              ? (props) => {
                  return (
                    <button
                      type="button"
                      data-testid="denied"
                      onClick={() => {
                        return void props.onSignOut()
                      }}
                    >
                      {props.user.email}
                    </button>
                  )
                }
              : undefined
          }
        >
          <div data-testid="protected" />
        </RequireAuthContainer>
      </AuthProvider>,
    )
  }

  const allowAll = () => {
    return true
  }

  const denyAll = () => {
    return false
  }

  it('mounts the children for an allowed user', async () => {
    const screen = await renderGuard(createTestClient({}, SIGNED_IN).auth, { hasAccess: allowAll })

    await expect.element(screen.getByTestId('protected')).toBeInTheDocument()
  })

  it('renders the denied slot, never the children, and lets that user sign out', async () => {
    const onSignedOut = vi.fn()
    const screen = await renderGuard(createTestClient({}, SIGNED_IN).auth, { hasAccess: denyAll, onSignedOut })

    await expect.element(screen.getByTestId('denied')).toHaveTextContent(USER.email)
    expect(screen.container.querySelector('[data-testid="protected"]')).toBeNull()

    await screen.getByTestId('denied').click()

    await vi.waitFor(() => {
      expect(onSignedOut).toHaveBeenCalledOnce()
    })

    await expect.element(screen.getByTestId('fallback')).toBeInTheDocument()
  })

  it('renders nothing for a denied user when the host passed no denied slot', async () => {
    const screen = await renderGuard(createTestClient({}, SIGNED_IN).auth, { hasAccess: denyAll, hasDeniedSlot: false })

    expect(screen.container.querySelector('[data-testid]')).toBeNull()
  })

  it('shows the fallback and calls onUnauthenticated for a signed-out visitor', async () => {
    const onUnauthenticated = vi.fn()
    const screen = await renderGuard(createTestClient({}, SIGNED_OUT).auth, { onUnauthenticated })

    await expect.element(screen.getByTestId('fallback')).toBeInTheDocument()
    expect(onUnauthenticated).toHaveBeenCalledOnce()
  })

  it('resolves an unknown session into the children', async () => {
    const screen = await renderGuard(createTestClient().auth)

    await expect.element(screen.getByTestId('protected')).toBeInTheDocument()
  })

  it('stays signed out when a sign-out lands while the session is loading', async () => {
    const onUnauthenticated = vi.fn()
    const me = deferred()
    const { auth, api } = createTestClient({ me: me.handler })
    const screen = await renderGuard(auth, { onUnauthenticated })

    await vi.waitFor(() => {
      expect(api.countOf('me')).toBe(1)
    })

    await auth.signOut()
    me.resolve(okResponse(USER))

    await vi.waitFor(() => {
      expect(onUnauthenticated).toHaveBeenCalledOnce()
    })

    expect(screen.container.querySelector('[data-testid="protected"]')).toBeNull()
  })
})

describe('authProvider', () => {
  const Menu = () => {
    return (
      <UserMenuContainer
        onSignedOut={vi.fn()}
        render={() => {
          return null
        }}
      />
    )
  }

  it('is required by the containers', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(render(<Menu />)).rejects.toThrow('must be used inside <AuthProvider client={auth}>')

    consoleError.mockRestore()
  })

  it('refuses a client that createAuthClient did not make', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const copy = { ...createTestClient().auth }

    await expect(
      render(
        <AuthProvider client={copy}>
          <Menu />
        </AuthProvider>,
      ),
    ).rejects.toThrow('must come from createAuthClient')

    consoleError.mockRestore()
  })
})
