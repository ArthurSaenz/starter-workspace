import { Provider, createStore } from 'jotai'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { defineExperiments } from '..'

const { ExperimentsNames, experimentsModel, FeatureFlag } = defineExperiments({
  demo: { vwoId: '57', initial: 'pending' },
})

const HookConsumer = () => {
  return <p>{experimentsModel.useExperimentByName(ExperimentsNames.demo)}</p>
}

const FlagConsumer = () => {
  return <FeatureFlag experimentId={ExperimentsNames.demo} variants={{ _default: <i>control</i>, '2': <b>2</b> }} />
}

const createStoreWithVariation = () => {
  const store = createStore()

  store.set(experimentsModel.$experimentsValuesMap, { [ExperimentsNames.demo]: '2' })

  return store
}

describe('a VWO variation known before the page hydrates', () => {
  it.each([
    ['useExperimentByName', HookConsumer],
    ['FeatureFlag', FlagConsumer],
  ])('%s hydrates the prerendered value first, then shows the variation', async (_name, Consumer) => {
    const onRecoverableError = vi.fn()
    const container = document.createElement('div')

    container.innerHTML = renderToString(
      <Provider store={createStore()}>
        <Consumer />
      </Provider>,
    )

    const root = hydrateRoot(
      container,
      <Provider store={createStoreWithVariation()}>
        <Consumer />
      </Provider>,
      { onRecoverableError },
    )

    await expect
      .poll(() => {
        return container.textContent
      })
      .toBe('2')

    expect(onRecoverableError).not.toHaveBeenCalled()

    root.unmount()
  })

  it('is shown from the first render of a client-only mount', async () => {
    const onRender = vi.fn()

    const Probe = () => {
      onRender(experimentsModel.useExperimentByName(ExperimentsNames.demo))

      return null
    }

    await render(
      <Provider store={createStoreWithVariation()}>
        <Probe />
      </Provider>,
    )

    expect(onRender.mock.calls[0]).toEqual(['2'])
  })
})
