/* eslint-disable sonarjs/no-clear-text-protocols -- http URLs are the test input */
import { describe, expect, it } from 'vitest'

import { hasAbsoluteURL } from '../is-absolute-url'

describe('hasAbsoluteURL', () => {
  it('should return true for standard HTTP URLs', () => {
    expect(hasAbsoluteURL('http://example.com')).toBe(true)
    expect(hasAbsoluteURL('https://example.com')).toBe(true)
    expect(hasAbsoluteURL('https://example.com/')).toBe(true)
    expect(hasAbsoluteURL('http://example.com/path/to/resource')).toBe(true)
    expect(hasAbsoluteURL('http://example.com/path/to/resource?query=value')).toBe(true)

    expect(hasAbsoluteURL('http://subdomain.example.com')).toBe(true)
    expect(hasAbsoluteURL('https://sub1.sub2.example.com')).toBe(true)
    expect(hasAbsoluteURL('http://multiple.sub.domains.example.com/path')).toBe(true)
    expect(hasAbsoluteURL('https://api.service.example.com:8080')).toBe(true)
  })

  it('should return true for other common protocols', () => {
    expect(hasAbsoluteURL('ftp://files.example.com')).toBe(true)
    expect(hasAbsoluteURL('sftp://secure.example.com')).toBe(true)
    expect(hasAbsoluteURL('mailto:user@example.com')).toBe(true)
    expect(hasAbsoluteURL('file:///path/to/file')).toBe(true)
  })

  it('should return true for custom protocols', () => {
    expect(hasAbsoluteURL('custom+protocol://example.com')).toBe(true)
    expect(hasAbsoluteURL('git+ssh://git@github.com/user/repo.git')).toBe(true)
  })

  it('should return false for relative URLs', () => {
    expect(hasAbsoluteURL('/path/to/resource')).toBe(false)
    expect(hasAbsoluteURL('./relative/path')).toBe(false)
    expect(hasAbsoluteURL('../parent/path')).toBe(false)
    expect(hasAbsoluteURL('path/to/resource')).toBe(false)
  })

  it('should return false for invalid or malformed URLs', () => {
    expect(hasAbsoluteURL('')).toBe(false)
    expect(hasAbsoluteURL('://no-protocol.com')).toBe(false)
    expect(hasAbsoluteURL('123://invalid-protocol.com')).toBe(false)
    expect(hasAbsoluteURL(' http://space-prefix.com')).toBe(false) // INFO: need to be careful with this case
  })
})
