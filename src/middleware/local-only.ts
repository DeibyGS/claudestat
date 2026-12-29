import type { Request, Response, NextFunction } from 'express'

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

function isLoopbackUrl(url: string): boolean {
  try { return LOOPBACK.has(new URL(url).hostname) } catch { return false }
}

/**
 * Binding to 127.0.0.1 does not stop web pages: the browser runs on this machine.
 * - Host: a DNS-rebinding page reaches us under its own domain name.
 * - Origin: sent by browsers on cross-origin writes, never by the CLI or the hooks.
 * - Sec-Fetch-Site: covers no-cors requests that carry no Origin. Following a
 *   link to the dashboard is a navigation and stays allowed.
 */
export function localOnly(req: Request, res: Response, next: NextFunction): void {
  const { host, origin } = req.headers
  const site = req.headers['sec-fetch-site']
  // 'document' is the address bar; an iframe navigates too, but its dest is 'iframe'
  const isNavigation = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document'

  const allowed = !!host && isLoopbackUrl(`http://${host}`)
    && (origin === undefined || isLoopbackUrl(origin))
    && (site !== 'cross-site' || isNavigation)

  if (!allowed) { res.status(403).json({ error: 'Forbidden: local requests only' }); return }
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  next()
}
