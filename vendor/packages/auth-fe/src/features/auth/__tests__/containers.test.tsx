import { StrictMode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { AuthFormContainer } from '../containers/auth-form-container.js'
import { AuthProvider, AuthProviderContainer } from '../containers/auth-provider-container.js'
import { AuthVerifyContainer } from '../containers/auth-verify-container.js'
import { RequireAuthContainer } from '../containers/require-auth-container.js'
import { UserMenuContainer } from '../containers/user-menu-container.js'
import { createAuthStore } from '../services/main.js'
import type { AuthClient, AuthFormContainerProps, AuthFormRenderProps, AuthState } from '../types.js'
import { USER } from './fixtures.js'
import type { TestUser } from './fixtures.js'

const fakeClient = (overrides: Partial<AuthClient<TestUser>> = {}): AuthClient<TestUser> => {
  return {
    requestMagicLink: vi.fn(async () => {}),
    verifyMagicLink: vi.fn(async () => {
      return { ok: true, redirect: '/chat' }
    }),
    me: vi.fn(async () => {
      return USER
    }),
    refresh: vi.fn(async () => {
      return false
    }),
    logout: vi.fn(async () => {}),
    ...overrides,
  }
}

const storeWith = (initialState: Partial<AuthState<TestUser>>, client = fakeClient()) => {
  return createAuthStore(client, { initialState })
}

describe('authProviderContainer', () => {
  it('is also exported under its original name', () => {
    expect(AuthProvider).toBe(AuthProviderContainer)
  })
})

describe('authFormContainer', () => {
  it('resolves an unknown session through fetchMe', async () => {
    const client = fakeClient({
      me: vi.fn(() => {
        return new Promise<TestUser>(() => {})
      }),
    })

    const screen = await render(
      <AuthProvider store={storeWith({}, client)}>
        <AuthFormContainer
          onAuthenticated={vi.fn()}
          render={(props) => {
            return <div data-testid="form">{props.status}</div>
          }}
        />
      </AuthProvider>,
    )

    await expect.element(screen.getByTestId('form')).toHaveTextContent('unknown')
    expect(client.me).toHaveBeenCalledOnce()
  })

  it('hands an authenticated visitor the safe redirect target once', async () => {
    const onAuthenticated = vi.fn()
    const store = storeWith({ status: 'authenticated', user: USER })

    // A fresh inline callback per render is what hosts write; it must not re-fire the hand-off.
    const tree = () => {
      return (
        <AuthProvider store={store}>
          <AuthFormContainer
            redirect="//evil.com"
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

  it('submits with the safe redirect and exposes the sent state', async () => {
    const client = fakeClient()

    const screen = await render(
      <AuthProvider store={storeWith({ status: 'unauthenticated' }, client)}>
        <AuthFormContainer
          redirect="/chat/1"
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
    expect(client.requestMagicLink).toHaveBeenCalledWith({ email: 'a@b.com', redirectUrl: '/chat/1' })

    await screen.getByRole('button', { name: 'reset' }).click()
    await expect.element(screen.getByTestId('sent')).toHaveTextContent('none')
  })

  const renderFormProps = async (client: AuthClient<TestUser>, props: Partial<AuthFormContainerProps> = {}) => {
    const seen: AuthFormRenderProps[] = []

    await render(
      <AuthProvider store={storeWith({ status: 'unauthenticated' }, client)}>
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

    return seen.at(-1)!
  }

  it('renders google: null and authError: null when Google is off', async () => {
    const props = await renderFormProps(fakeClient())

    expect(Object.keys(props).sort()).toEqual([
      'authError',
      'error',
      'google',
      'loading',
      'onSubmit',
      'onUseDifferentEmail',
      'sentToEmail',
      'status',
    ])

    expect(props.google).toBeNull()
    expect(props.authError).toBeNull()
  })

  it('onStart starts Google with the safe redirect', async () => {
    const startGoogleSignIn = vi.fn()
    const client = fakeClient({ startGoogleSignIn })

    const inApp = await renderFormProps(client, { redirect: '/trips' })
    const offSite = await renderFormProps(client, { redirect: '//evil.com' })

    inApp.google?.onStart()
    offSite.google?.onStart()

    expect(startGoogleSignIn.mock.calls).toEqual([['/trips'], ['/']])
  })

  it('passes a known authError through and drops an unknown one', async () => {
    expect((await renderFormProps(fakeClient(), { authError: 'not_allowed' })).authError).toBe('not_allowed')
    expect((await renderFormProps(fakeClient(), { authError: 'nope' })).authError).toBeNull()
  })
})

describe('authVerifyContainer', () => {
  const renderVerify = (
    token: string | undefined,
    client: AuthClient<TestUser>,
    onVerified = vi.fn(),
    store = storeWith({}, client),
  ) => {
    return render(
      <AuthProvider store={store}>
        <AuthVerifyContainer
          token={token}
          redirect="/fallback"
          onVerified={onVerified}
          render={(state) => {
            return <div data-testid="verify">{state}</div>
          }}
        />
      </AuthProvider>,
    )
  }

  it('errors without a token', async () => {
    const screen = await renderVerify(undefined, fakeClient())

    await expect.element(screen.getByTestId('verify')).toHaveTextContent('error')
  })

  it('errors when verification fails', async () => {
    const screen = await renderVerify(
      'bad',
      fakeClient({
        verifyMagicLink: vi.fn(async () => {
          return { ok: false, errorCode: 'INVALID_OR_EXPIRED_TOKEN' }
        }),
      }),
    )

    await expect.element(screen.getByTestId('verify')).toHaveTextContent('error')
  })

  it('errors when the user cannot be loaded after a verified token', async () => {
    const screen = await renderVerify(
      'good',
      fakeClient({
        me: vi.fn(async () => {
          throw Object.assign(new Error('401'), { status: 401 })
        }),
      }),
    )

    await expect.element(screen.getByTestId('verify')).toHaveTextContent('error')
  })

  it('hands the verified redirect over once the user is loaded', async () => {
    const onVerified = vi.fn()

    await renderVerify('good', fakeClient(), onVerified)

    await vi.waitFor(() => {
      expect(onVerified).toHaveBeenCalledWith('/chat')
    })
  })

  it('falls back to the redirect prop when the response has none', async () => {
    const onVerified = vi.fn()

    await renderVerify(
      'good',
      fakeClient({
        verifyMagicLink: vi.fn(async () => {
          return { ok: true }
        }),
      }),
      onVerified,
    )

    await vi.waitFor(() => {
      expect(onVerified).toHaveBeenCalledWith('/fallback')
    })
  })

  it('spends the single-use token once under StrictMode', async () => {
    const onVerified = vi.fn()
    let spent = false

    const client = fakeClient({
      verifyMagicLink: vi.fn(async () => {
        if (spent) return { ok: false, errorCode: 'INVALID_OR_EXPIRED_TOKEN' }

        spent = true

        return { ok: true, redirect: '/chat' }
      }),
    })

    const screen = await render(
      <StrictMode>
        <AuthProvider store={storeWith({}, client)}>
          <AuthVerifyContainer
            token="good"
            onVerified={onVerified}
            render={(state) => {
              return <div data-testid="verify">{state}</div>
            }}
          />
        </AuthProvider>
      </StrictMode>,
    )

    await vi.waitFor(() => {
      expect(onVerified).toHaveBeenCalledWith('/chat')
    })

    expect(client.verifyMagicLink).toHaveBeenCalledOnce()
    await expect.element(screen.getByTestId('verify')).not.toHaveTextContent('error')
  })

  it('loads /me exactly once per verify', async () => {
    const onVerified = vi.fn()
    const client = fakeClient()

    await renderVerify('good', client, onVerified)

    await vi.waitFor(() => {
      expect(onVerified).toHaveBeenCalledOnce()
    })

    expect(client.me).toHaveBeenCalledOnce()
  })

  it('does not hand off a verify that resolves after the page unmounted', async () => {
    const onVerified = vi.fn()
    const verified = Promise.withResolvers<{ ok: boolean; redirect?: string }>()

    const client = fakeClient({
      verifyMagicLink: vi.fn(() => {
        return verified.promise
      }),
    })

    const store = storeWith({}, client)
    const verify = vi.spyOn(store, 'verify')
    const screen = await renderVerify('good', client, onVerified, store)

    await vi.waitFor(() => {
      expect(client.verifyMagicLink).toHaveBeenCalledOnce()
    })

    await screen.unmount()
    verified.resolve({ ok: true, redirect: '/chat' })
    await verify.mock.results[0]!.value

    // The container's continuation runs after the store's promise settles.
    await new Promise((resolve) => {
      setTimeout(resolve)
    })

    expect(store.getState().status).toBe('authenticated')
    expect(onVerified).not.toHaveBeenCalled()
  })

  it('errors without onVerified or a /me when logout lands during verify', async () => {
    const onVerified = vi.fn()
    const verified = Promise.withResolvers<{ ok: boolean; redirect?: string }>()

    const client = fakeClient({
      verifyMagicLink: vi.fn(() => {
        return verified.promise
      }),
    })

    const store = storeWith({}, client)

    const screen = await render(
      <AuthProvider store={store}>
        <AuthVerifyContainer
          token="good"
          onVerified={onVerified}
          render={(state) => {
            return <div data-testid="verify">{state}</div>
          }}
        />
      </AuthProvider>,
    )

    await vi.waitFor(() => {
      expect(client.verifyMagicLink).toHaveBeenCalledOnce()
    })

    await store.logout()
    verified.resolve({ ok: true, redirect: '/chat' })

    await expect.element(screen.getByTestId('verify')).toHaveTextContent('error')
    expect(onVerified).not.toHaveBeenCalled()
    expect(client.me).not.toHaveBeenCalled()
    expect(store.getState().status).toBe('unauthenticated')
  })
})

describe('userMenuContainer', () => {
  const renderMenu = (state: Partial<AuthState<TestUser>>, onLoggedOut = vi.fn()) => {
    const store = storeWith(state)

    return {
      store,
      screen: render(
        <AuthProvider store={store}>
          <UserMenuContainer<TestUser>
            onLoggedOut={onLoggedOut}
            render={(props) => {
              return (
                <button
                  type="button"
                  onClick={() => {
                    return void props.onLogout()
                  }}
                >
                  {props.user.email}
                </button>
              )
            }}
          />
        </AuthProvider>,
      ),
    }
  }

  it('renders nothing when not authenticated', async () => {
    const { screen } = renderMenu({ status: 'unauthenticated' })

    expect((await screen).container.querySelector('button')).toBeNull()
  })

  it('logs out, clears the session, then calls onLoggedOut', async () => {
    const onLoggedOut = vi.fn()
    const { store, screen } = renderMenu({ status: 'authenticated', user: USER }, onLoggedOut)

    await (await screen).getByRole('button', { name: USER.email }).click()

    await vi.waitFor(() => {
      expect(onLoggedOut).toHaveBeenCalledOnce()
    })

    expect(store.getState()).toMatchObject({ status: 'unauthenticated', user: null })
  })
})

describe('requireAuthContainer', () => {
  const renderGuard = (
    state: Partial<AuthState<TestUser>>,
    options: { onUnauthenticated?: () => void; hasAccess?: (user: TestUser) => boolean } = {},
  ) => {
    return render(
      <AuthProvider store={storeWith(state)}>
        <RequireAuthContainer<TestUser>
          onUnauthenticated={options.onUnauthenticated ?? vi.fn()}
          onLoggedOut={vi.fn()}
          fallback={<div data-testid="fallback" />}
          hasAccess={options.hasAccess}
          renderDenied={(props) => {
            return <div data-testid="denied">{props.user.email}</div>
          }}
        >
          <div data-testid="protected" />
        </RequireAuthContainer>
      </AuthProvider>,
    )
  }

  it('mounts the children for an allowed user', async () => {
    const screen = await renderGuard(
      { status: 'authenticated', user: USER },
      {
        hasAccess: () => {
          return true
        },
      },
    )

    await expect.element(screen.getByTestId('protected')).toBeInTheDocument()
  })

  it('renders the denied slot, never the children, for a user hasAccess rejects', async () => {
    const screen = await renderGuard(
      { status: 'authenticated', user: USER },
      {
        hasAccess: () => {
          return false
        },
      },
    )

    await expect.element(screen.getByTestId('denied')).toHaveTextContent(USER.email)
    expect(screen.container.querySelector('[data-testid="protected"]')).toBeNull()
  })

  const denyAll = () => {
    return false
  }

  it('lets a denied user log out, then calls onLoggedOut', async () => {
    const onLoggedOut = vi.fn()
    const store = storeWith({ status: 'authenticated', user: USER })

    const screen = await render(
      <AuthProvider store={store}>
        <RequireAuthContainer<TestUser>
          onUnauthenticated={vi.fn()}
          onLoggedOut={onLoggedOut}
          fallback={<div data-testid="fallback" />}
          hasAccess={denyAll}
          renderDenied={(props) => {
            return (
              <button
                type="button"
                onClick={() => {
                  return void props.onLogout()
                }}
              >
                leave
              </button>
            )
          }}
        >
          <div data-testid="protected" />
        </RequireAuthContainer>
      </AuthProvider>,
    )

    await screen.getByRole('button', { name: 'leave' }).click()

    await vi.waitFor(() => {
      expect(onLoggedOut).toHaveBeenCalledOnce()
    })

    expect(store.getState()).toMatchObject({ status: 'unauthenticated', user: null })
    await expect.element(screen.getByTestId('fallback')).toBeInTheDocument()
  })

  it('renders nothing for a denied user when the host passed no denied slot', async () => {
    const screen = await render(
      <AuthProvider store={storeWith({ status: 'authenticated', user: USER })}>
        <RequireAuthContainer<TestUser>
          onUnauthenticated={vi.fn()}
          onLoggedOut={vi.fn()}
          fallback={<div data-testid="fallback" />}
          hasAccess={denyAll}
        >
          <div data-testid="protected" />
        </RequireAuthContainer>
      </AuthProvider>,
    )

    expect(screen.container.querySelector('[data-testid]')).toBeNull()
  })

  it('shows the fallback and calls onUnauthenticated for a signed-out visitor', async () => {
    const onUnauthenticated = vi.fn()
    const screen = await renderGuard({ status: 'unauthenticated' }, { onUnauthenticated })

    await expect.element(screen.getByTestId('fallback')).toBeInTheDocument()
    expect(onUnauthenticated).toHaveBeenCalledOnce()
    expect(screen.container.querySelector('[data-testid="protected"]')).toBeNull()
  })

  it('resolves an unknown session into the children', async () => {
    const screen = await renderGuard({})

    await expect.element(screen.getByTestId('protected')).toBeInTheDocument()
  })

  it('stays signed out when logout lands while the session is loading', async () => {
    const onUnauthenticated = vi.fn()
    const me = Promise.withResolvers<TestUser>()

    const client = fakeClient({
      me: vi.fn(() => {
        return me.promise
      }),
    })

    const store = storeWith({}, client)

    const screen = await render(
      <AuthProvider store={store}>
        <RequireAuthContainer<TestUser>
          onUnauthenticated={onUnauthenticated}
          onLoggedOut={vi.fn()}
          fallback={<div data-testid="fallback" />}
        >
          <div data-testid="protected" />
        </RequireAuthContainer>
      </AuthProvider>,
    )

    await vi.waitFor(() => {
      expect(client.me).toHaveBeenCalledOnce()
    })

    await store.logout()
    me.resolve(USER)

    await vi.waitFor(() => {
      expect(onUnauthenticated).toHaveBeenCalledOnce()
    })

    await expect.element(screen.getByTestId('fallback')).toBeInTheDocument()
    expect(screen.container.querySelector('[data-testid="protected"]')).toBeNull()
    expect(store.getState()).toMatchObject({ status: 'unauthenticated', user: null })
  })
})

describe('authProvider', () => {
  it('fails loudly when a container is rendered without it', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      render(
        <UserMenuContainer
          onLoggedOut={vi.fn()}
          render={() => {
            return null
          }}
        />,
      ),
    ).rejects.toThrow('useAuthStore must be used inside <AuthProvider>')

    consoleError.mockRestore()
  })
})
