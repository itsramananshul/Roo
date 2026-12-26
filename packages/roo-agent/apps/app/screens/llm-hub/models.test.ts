import { describe, expect, it } from 'bun:test'
import { toHubUrl } from './models'

describe('toHubUrl', () => {
  it('adds https to a bare address, including one that begins with "http"', () => {
    expect(toHubUrl('chat.deepseek.com')).toBe('https://chat.deepseek.com')
    expect(toHubUrl('httpbin.org')).toBe('https://httpbin.org')
    expect(toHubUrl('localhost:3000/chat')).toBe('https://localhost:3000/chat')
  })

  it('keeps an address that names http or https, in any case', () => {
    expect(toHubUrl('http://localhost:3000')).toBe('http://localhost:3000')
    expect(toHubUrl('HTTPS://claude.ai/new')).toBe('HTTPS://claude.ai/new')
  })

  it('ignores spaces around it and one trailing slash', () => {
    expect(toHubUrl('  https://claude.ai/ ')).toBe('https://claude.ai')
  })

  it('refuses what is not an address', () => {
    expect(toHubUrl('   ')).toBeNull()
    expect(toHubUrl('not a site')).toBeNull()
    expect(toHubUrl('https://')).toBeNull()
  })
})
