export const ROOM_CODE_PATTERN = /^[A-Z0-9]{6}$/

export const LIMITS = {
  maxTextLength: 100_000,
  maxFilesPerRoom: 40,
  maxFilesPerSender: 20,
  maxFileSizeBytes: 100 * 1024 * 1024,
  maxFileNameLength: 255,
  maxRooms: 5_000,
  maxSocketsPerRoom: 50,
  maxConnectionsPerIp: 30,
  emptyRoomTtlMs: 10 * 60 * 1000,
} as const

/**
 * Limits are applied per client IP (not per socket id) so that reconnecting
 * cannot bypass them. Values are kept generous because several users on the
 * same network can share one public IP.
 */
export const RATE_LIMITS = {
  windowMs: 60_000,
  joinPerWindow: 120,
  textPerWindow: 1_500,
  filePerWindow: 240,
  signalPerWindow: 1_500,
} as const

/** Vite's default port. The Node server hosts Vite in middleware mode, so this is the only listener. */
export const DEFAULT_PORT = 5173

export function isDev(): boolean {
  return process.env.NODE_ENV !== 'production'
}

export function getPort(): number {
  const parsed = Number.parseInt(process.env.PORT ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_PORT
}

export function getHostname(): string {
  const bindHost = process.env.BIND_HOST || process.env.LISTEN_HOST
  if (bindHost) return bindHost
  return isDev() ? '127.0.0.1' : '0.0.0.0'
}

export type ConfiguredOrigins = '*' | string[] | null

export function getConfiguredOrigins(): ConfiguredOrigins {
  const raw = process.env.CORS_ORIGIN?.trim()
  if (!raw) return null
  if (raw === '*') return '*'
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
}

export function getCorsOrigin(): string | string[] | boolean {
  const origins = getConfiguredOrigins()
  if (origins === '*') return '*'
  if (origins) return origins
  // Dev echoes the request origin. Production allows same-origin only, and the
  // Socket.IO handshake middleware blocks cross-site WebSocket connections.
  return isDev()
}

/**
 * Browser origins must match the configured list, or in the default case the
 * request host. Requests without an Origin header are non-browser clients and
 * are allowed to pass this check.
 */
export function isOriginAllowed(origin: string | undefined, hosts: string[]): boolean {
  const origins = getConfiguredOrigins()
  if (origins === '*') return true
  if (!origin) return true
  if (origins) return origins.includes(origin)
  try {
    const parsed = new URL(origin)
    return hosts.some((host) => host.toLowerCase() === parsed.host.toLowerCase())
  } catch {
    return false
  }
}
