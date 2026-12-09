import { describe, expect, it } from 'bun:test'
import {
  type ChallengeSignals,
  detectChallenge,
  formatChallengeNote,
  probeChallenge,
} from './challenge'

const page = (extra: Partial<ChallengeSignals>): ChallengeSignals => ({
  url: 'https://shop.test/login',
  title: 'Sign in',
  text: 'Email Password',
  frames: [],
  markers: [],
  ...extra,
})

describe('detectChallenge', () => {
  it('flags a visible reCAPTCHA checkbox or image challenge', () => {
    expect(
      detectChallenge(
        page({
          frames: [
            {
              src: 'https://www.google.com/recaptcha/api2/anchor?k=x&size=normal',
              visible: true,
            },
          ],
        }),
      )?.provider,
    ).toBe('reCAPTCHA')
    expect(
      detectChallenge(
        page({
          frames: [
            {
              src: 'https://www.recaptcha.net/recaptcha/enterprise/bframe?k=x',
              visible: true,
            },
          ],
        }),
      )?.provider,
    ).toBe('reCAPTCHA')
  })

  it('ignores invisible reCAPTCHA v3 badges and hidden challenge frames', () => {
    expect(
      detectChallenge(
        page({
          frames: [
            {
              src: 'https://www.google.com/recaptcha/api2/anchor?k=x&size=invisible',
              visible: true,
            },
            {
              src: 'https://www.google.com/recaptcha/api2/bframe?k=x',
              visible: false,
            },
            {
              src: 'https://challenges.cloudflare.com/turnstile/v0/x',
              visible: false,
            },
          ],
        }),
      ),
    ).toBeNull()
  })

  it('flags hCaptcha, Turnstile, DataDome and Arkose frames', () => {
    const providerFor = (src: string) =>
      detectChallenge(page({ frames: [{ src, visible: true }] }))?.provider
    expect(providerFor('https://newassets.hcaptcha.com/captcha/v1/x')).toBe(
      'hCaptcha',
    )
    expect(
      providerFor(
        'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x',
      ),
    ).toBe('Cloudflare Turnstile')
    expect(providerFor('https://geo.captcha-delivery.com/captcha/?x')).toBe(
      'DataDome',
    )
    expect(providerFor('https://client-api.arkoselabs.com/fc/gc/')).toBe(
      'Arkose Labs (FunCaptcha)',
    )
    // Look-alike hosts are not challenges.
    expect(providerFor('https://hcaptcha.com.evil.test/x')).toBeUndefined()
    expect(providerFor('not a url')).toBeUndefined()
  })

  it('flags Cloudflare interstitials by title + text or challenge markers', () => {
    expect(
      detectChallenge(
        page({
          title: 'Just a moment...',
          text: 'shop.test\nVerify you are human by completing the action below.',
        }),
      )?.provider,
    ).toBe('Cloudflare challenge page')
    expect(
      detectChallenge(page({ markers: ['#challenge-form'] }))?.provider,
    ).toBe('Cloudflare challenge page')
    expect(detectChallenge(page({ markers: ['#px-captcha'] }))?.provider).toBe(
      'PerimeterX / HUMAN',
    )
  })

  it('does not flag pages that merely talk about verification', () => {
    expect(
      detectChallenge(
        page({
          title: 'How Cloudflare checks your browser',
          text: 'Article: checking if the site connection is secure is a common message.',
        }),
      ),
    ).toBeNull()
  })

  it('formats a hand-off note that forbids solving', () => {
    const note = formatChallengeNote({
      provider: 'hCaptcha',
      evidence: 'visible hcaptcha.com frame',
    })
    expect(note).toContain('Do not try to solve')
    expect(note).toContain('ask_user with kind "takeover"')
  })

  it('probe treats evaluate failures and junk as not detected', async () => {
    const failing = {
      Runtime: {
        evaluate: async () => {
          throw new Error('blocked')
        },
      },
    }
    expect(await probeChallenge(failing as never, 'https://a.test')).toBeNull()
    const junk = {
      Runtime: { evaluate: async () => ({ result: { value: 'x' } }) },
    }
    expect(await probeChallenge(junk as never, 'https://a.test')).toBeNull()
  })
})
