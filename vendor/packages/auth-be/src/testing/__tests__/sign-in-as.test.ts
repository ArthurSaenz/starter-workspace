import { describe, expect, it } from 'vitest'

import { createFakes, invitedUser } from '../../__tests__/helpers/fakes.js'
import { createMagicLinkAuth } from '../../create-auth.js'
import { signInAs } from '../index.js'

// `createAuth` with `signInAs` is covered in `lambda/__tests__/auth.test.ts`.
describe('signInAs', () => {
  it('opens a session on a bare engine, under its own cookie names', async () => {
    const user = invitedUser()
    const { config, sessions } = createFakes([user])
    const engine = createMagicLinkAuth({ ...config, cookies: { accessName: 'staff', refreshName: 'staff_refresh' } })
    const { headers } = await signInAs({ api: engine }, user)

    expect(headers.cookie).toMatch(/^staff=[^;]+; staff_refresh=[^;]+$/)
    expect((await engine.authenticate(headers)).user).toEqual(user)

    expect(
      (await engine.refreshSession({ refreshToken: engine.extractRefreshToken(headers)! })).refreshToken,
    ).toBeTruthy()

    expect(sessions).toHaveLength(2)
  })
})
