import { describe, expect, it } from 'bun:test'
import {
  describeMcpChange,
  describeWorkspaceChange,
} from '../../../src/api/services/chat-service.helpers'

describe('describeMcpChange', () => {
  it('reports a newly connected integration', () => {
    expect(describeMcpChange('klavis:ready', 'slack,klavis:ready')).toBe(
      'The following app integrations were connected: slack. Their tools are now available.',
    )
  })

  it('reports a disconnected integration', () => {
    expect(describeMcpChange('slack,klavis:ready', 'klavis:ready')).toBe(
      'The following app integrations were disconnected: slack. Their tools are no longer available.',
    )
  })

  it('reports both additions and removals in one notice', () => {
    expect(describeMcpChange('slack,klavis:ready', 'notion,klavis:ready')).toBe(
      'The following app integrations were disconnected: slack. Their tools are no longer available. The following app integrations were connected: notion. Their tools are now available.',
    )
  })

  it('reports Klavis becoming ready when the connected set is unchanged', () => {
    expect(
      describeMcpChange('slack,klavis:connecting', 'slack,klavis:ready'),
    ).toBe(
      'Klavis app integration tools are now available for the following connected apps: slack.',
    )
  })

  it('falls back to a generic notice when nothing meaningful changed', () => {
    expect(describeMcpChange('klavis:ready', 'klavis:stopped')).toBe(
      'Connected app integrations changed during this conversation. Use only tools that are currently registered.',
    )
  })

  it('treats an undefined previous key as no prior integrations', () => {
    expect(describeMcpChange(undefined, 'slack,klavis:ready')).toBe(
      'The following app integrations were connected: slack. Their tools are now available.',
    )
  })
})

describe('describeWorkspaceChange', () => {
  it('describes a workspace disconnect', () => {
    const notice = describeWorkspaceChange('/ws', undefined)
    expect(notice).toContain('The user disconnected the workspace')
    expect(notice).toContain('are no longer available')
  })

  it('describes a workspace connect', () => {
    expect(describeWorkspaceChange(undefined, '/ws')).toBe(
      'The user connected a workspace during this conversation. Filesystem tools are now available. Working directory: /ws',
    )
  })

  it('describes a workspace switch', () => {
    expect(describeWorkspaceChange('/old', '/new')).toBe(
      'The user switched workspace during this conversation. Filesystem tools now use the new working directory: /new',
    )
  })
})
