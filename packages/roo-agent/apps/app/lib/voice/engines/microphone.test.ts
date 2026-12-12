import { describe, expect, it } from 'bun:test'
import type { MicPermissionState } from '../micPermission'
import { microphoneError } from './microphone'

const notAllowed = (message = 'Permission denied') =>
  new DOMException(message, 'NotAllowedError')

const permission = (state: MicPermissionState) => async () => state

/**
 * A refused getUserMedia has three different fixes: the permission page
 * (Chrome never asked), Chrome's site settings (Chrome blocks Roo) or the
 * OS privacy settings (Chrome allows Roo but macOS/Windows does not).
 */
describe('microphoneError', () => {
  it('sends a never-asked panel to the permission page', async () => {
    const error = await microphoneError(notAllowed(), {
      permission: permission('prompt'),
      isMac: () => true,
    })
    expect(error.code).toBe('mic-needs-permission')
    expect(error.action).toBe('open-permission-page')
  })

  it('sends a Chrome block to the site settings', async () => {
    const error = await microphoneError(notAllowed(), {
      permission: permission('denied'),
      isMac: () => true,
    })
    expect(error.code).toBe('mic-blocked')
    expect(error.action).toBe('open-site-settings')
  })

  it('points to macOS System Settings when Chrome already allows the mic', async () => {
    const error = await microphoneError(notAllowed(), {
      permission: permission('granted'),
      isMac: () => true,
    })
    expect(error.code).toBe('mic-blocked-by-system')
    expect(error.message).toContain('System Settings')
    expect(error.message).not.toContain('allow it once in a tab')
    expect(error.action).toBeUndefined()
  })

  it('points to Windows privacy settings off the Mac', async () => {
    const error = await microphoneError(notAllowed(), {
      permission: permission('granted'),
      isMac: () => false,
    })
    expect(error.code).toBe('mic-blocked-by-system')
    expect(error.message).toContain('Privacy & security → Microphone')
  })

  it('reads Chrome’s "denied by system" message even when the state is unknown', async () => {
    const error = await microphoneError(
      notAllowed('Permission denied by system'),
      { permission: permission('unknown'), isMac: () => true },
    )
    expect(error.code).toBe('mic-blocked-by-system')
  })

  it('treats a speech recogniser not-allowed with a granted mic as the OS', async () => {
    const error = await microphoneError('not-allowed', {
      permission: permission('granted'),
      isMac: () => true,
    })
    expect(error.code).toBe('mic-blocked-by-system')
  })

  it('does not blame the OS for a refused speech service', async () => {
    const error = await microphoneError('service-not-allowed', {
      permission: permission('granted'),
      isMac: () => true,
    })
    expect(error.code).toBe('mic-needs-permission')
  })
})
