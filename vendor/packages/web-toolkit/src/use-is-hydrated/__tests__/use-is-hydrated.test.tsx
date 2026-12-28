import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { useIsHydrated } from '..'

interface ProbeProps {
  onRender?: (isHydrated: boolean) => void
}

const Probe = (props: ProbeProps) => {
  const { onRender } = props

  const isHydrated = useIsHydrated()

  onRender?.(isHydrated)

  return <p>{isHydrated ? 'client' : 'server'}</p>
}

describe('useIsHydrated', () => {
  it('hydrates the server markup without an error, then switches to true', async () => {
    const container = document.createElement('div')

    container.innerHTML = renderToString(<Probe />)

    expect(container.textContent).toBe('server')

    const onRender = vi.fn()
    const onRecoverableError = vi.fn()
    const root = hydrateRoot(container, <Probe onRender={onRender} />, { onRecoverableError })

    await expect
      .poll(() => {
        return container.textContent
      })
      .toBe('client')

    expect(onRender.mock.calls[0]).toEqual([false])
    expect(onRecoverableError).not.toHaveBeenCalled()

    root.unmount()
  })

  it('is true from the first render of a client-only mount', async () => {
    const onRender = vi.fn()

    await render(<Probe onRender={onRender} />)

    expect(onRender.mock.calls[0]).toEqual([true])
  })
})
