import { isIP } from 'node:net'

import type { HeaderBag } from '../node/inbound-headers.js'

// Added by CloudFront only when the origin request policy forwards it. Behind CloudFront the event's
// `requestContext.http.sourceIp` is the edge, not the browser, so it is never a fallback.
const VIEWER_ADDRESS_HEADER = 'cloudfront-viewer-address'

const BRACKETED_ADDRESS = /^\[([^\]]+)\]:\d+$/
const TRAILING_PORT = /:\d+$/

/**
 * The viewer IP from `CloudFront-Viewer-Address` (`<ip>:<port>`; IPv6 is not bracketed). CloudFront
 * always appends the port, so the last `:digits` is stripped. Anything that is not an IP is `undefined`.
 */
export const getViewerIp = (headers: HeaderBag): string | undefined => {
  const value = headers[VIEWER_ADDRESS_HEADER]

  if (typeof value !== 'string') {
    return undefined
  }

  const address = value.trim()
  const bracketed = BRACKETED_ADDRESS.exec(address)
  const ip = bracketed ? bracketed[1] : address.replace(TRAILING_PORT, '')

  return ip && isIP(ip) !== 0 ? ip : undefined
}
