import type { Server, Socket } from 'socket.io'
import { LIMITS, RATE_LIMITS } from './config.ts'
import { SlidingWindowLimiter } from './rate-limit.ts'
import {
  isValidFileMetadata,
  isValidRoomCode,
  RoomStore,
} from './rooms.ts'

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** `socket.id` changes on every reconnect, so rate limits are keyed by IP instead. */
function getClientIp(socket: Socket): string {
  const forwarded = socket.handshake.headers['x-forwarded-for']
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded
  if (typeof raw === 'string') {
    const first = raw.split(',')[0]?.trim()
    if (first) return first
  }
  return socket.handshake.address || 'unknown'
}

function inSameRoom(socket: Socket, target: Socket | undefined, roomId: string): boolean {
  return Boolean(target && socket.rooms.has(roomId) && target.rooms.has(roomId))
}

type SdpPayload = { type: string; sdp: string }

function isValidSdp(value: unknown): value is SdpPayload {
  const record = asRecord(value)
  return Boolean(
    record &&
      typeof record.type === 'string' &&
      record.type.length <= 32 &&
      typeof record.sdp === 'string' &&
      record.sdp.length <= 100_000,
  )
}

type CandidatePayload = {
  candidate: string
  sdpMid: string | null
  sdpMLineIndex: number | null
  usernameFragment: string | null
}

function parseCandidate(value: unknown): CandidatePayload | null {
  const record = asRecord(value)
  if (!record) return null
  if (typeof record.candidate !== 'string' || record.candidate.length > 4_096) return null
  const { sdpMid, sdpMLineIndex, usernameFragment } = record
  if (sdpMid !== undefined && sdpMid !== null && (typeof sdpMid !== 'string' || sdpMid.length > 128)) {
    return null
  }
  if (
    sdpMLineIndex !== undefined &&
    sdpMLineIndex !== null &&
    (typeof sdpMLineIndex !== 'number' || !Number.isFinite(sdpMLineIndex))
  ) {
    return null
  }
  if (
    usernameFragment !== undefined &&
    usernameFragment !== null &&
    (typeof usernameFragment !== 'string' || usernameFragment.length > 256)
  ) {
    return null
  }
  return {
    candidate: record.candidate,
    sdpMid: typeof sdpMid === 'string' ? sdpMid : null,
    sdpMLineIndex: typeof sdpMLineIndex === 'number' ? sdpMLineIndex : null,
    usernameFragment: typeof usernameFragment === 'string' ? usernameFragment : null,
  }
}

function guard<T extends unknown[]>(handler: (...args: T) => void): (...args: T) => void {
  return (...args: T) => {
    try {
      handler(...args)
    } catch (error) {
      log(`Socket handler error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export function attachSockets(io: Server, rooms: RoomStore): void {
  const joinLimiter = new SlidingWindowLimiter(RATE_LIMITS.windowMs, RATE_LIMITS.joinPerWindow)
  const textLimiter = new SlidingWindowLimiter(RATE_LIMITS.windowMs, RATE_LIMITS.textPerWindow)
  const fileLimiter = new SlidingWindowLimiter(RATE_LIMITS.windowMs, RATE_LIMITS.filePerWindow)
  const signalLimiter = new SlidingWindowLimiter(RATE_LIMITS.windowMs, RATE_LIMITS.signalPerWindow)
  const connectionsByIp = new Map<string, number>()

  const pruneTimer = setInterval(() => {
    joinLimiter.prune()
    textLimiter.prune()
    fileLimiter.prune()
    signalLimiter.prune()
    const removed = rooms.prune()
    if (removed > 0) log(`Pruned ${removed} idle room(s)`)
  }, 60_000)
  pruneTimer.unref()

  io.on('connection', (socket: Socket) => {
    const ip = getClientIp(socket)
    const active = connectionsByIp.get(ip) ?? 0
    if (active >= LIMITS.maxConnectionsPerIp) {
      socket.emit('error-message', { message: 'Too many connections from this address.' })
      socket.disconnect(true)
      return
    }
    connectionsByIp.set(ip, active + 1)
    socket.once('disconnect', () => {
      const remaining = (connectionsByIp.get(ip) ?? 1) - 1
      if (remaining <= 0) connectionsByIp.delete(ip)
      else connectionsByIp.set(ip, remaining)
    })

    log(`Connected ${socket.id}`)

    socket.on('join-room', guard((rawRoomId: unknown) => {
      if (!joinLimiter.allow(ip)) {
        socket.emit('error-message', { message: 'Too many join attempts. Slow down.' })
        return
      }
      if (!isValidRoomCode(rawRoomId)) {
        socket.emit('error-message', { message: 'Invalid room code.' })
        return
      }
      const roomId = rawRoomId

      const result = rooms.join(roomId, socket.id)
      if ('error' in result) {
        socket.emit('error-message', { message: result.error })
        return
      }

      const previousRooms = [...socket.rooms].filter((name) => name !== socket.id && name !== roomId)
      for (const previous of previousRooms) {
        socket.leave(previous)
        rooms.leaveRoom(previous, socket.id)
        socket.to(previous).emit('user-left', socket.id)
      }

      socket.join(roomId)
      const peers = [...result.sockets].filter((id) => id !== socket.id)
      socket.emit('room-state', {
        text: result.text,
        files: result.files,
        peers,
      })
      socket.to(roomId).emit('user-joined', socket.id)
      log(`${socket.id} joined ${roomId} (${result.sockets.size} in room)`)
    }))

    socket.on('text-update', guard((raw: unknown) => {
      const payload = asRecord(raw)
      if (!payload) return
      if (!textLimiter.allow(ip)) return
      const { roomId, text } = payload
      if (!isValidRoomCode(roomId) || !socket.rooms.has(roomId)) return
      if (typeof text !== 'string') return
      if (text.length > LIMITS.maxTextLength) {
        socket.emit('error-message', { message: 'Shared text is too long.' })
        return
      }
      if (!rooms.setText(roomId, text)) return
      socket.to(roomId).emit('text-update', text)
    }))

    socket.on('webrtc-offer', guard((raw: unknown) => {
      const payload = asRecord(raw)
      if (!payload || !isValidSdp(payload.offer)) return
      relaySignal(socket, ip, payload, 'webrtc-offer', {
        offer: { type: payload.offer.type, sdp: payload.offer.sdp },
        senderSocketId: socket.id,
      })
    }))

    socket.on('webrtc-answer', guard((raw: unknown) => {
      const payload = asRecord(raw)
      if (!payload || !isValidSdp(payload.answer)) return
      relaySignal(socket, ip, payload, 'webrtc-answer', {
        answer: { type: payload.answer.type, sdp: payload.answer.sdp },
        senderSocketId: socket.id,
      })
    }))

    socket.on('webrtc-ice-candidate', guard((raw: unknown) => {
      const payload = asRecord(raw)
      if (!payload) return
      const candidate = parseCandidate(payload.candidate)
      if (!candidate) return
      relaySignal(socket, ip, payload, 'webrtc-ice-candidate', {
        candidate,
        senderSocketId: socket.id,
      })
    }))

    socket.on('file-metadata', guard((raw: unknown) => {
      const payload = asRecord(raw)
      if (!payload) return
      if (!fileLimiter.allow(ip)) {
        socket.emit('error-message', { message: 'Too many file events.' })
        return
      }
      const { roomId, fileMetadata } = payload
      if (!isValidRoomCode(roomId) || !socket.rooms.has(roomId)) return
      if (!isValidFileMetadata(fileMetadata)) {
        socket.emit('error-message', { message: 'Invalid file metadata.' })
        return
      }

      // Keep only known fields so arbitrary extra properties are never stored
      // or broadcast, and always trust the socket id from the connection.
      const stored = {
        id: fileMetadata.id,
        name: fileMetadata.name,
        size: fileMetadata.size,
        type: fileMetadata.type,
        senderSocketId: socket.id,
      }
      const added = rooms.addFile(roomId, stored)
      if ('error' in added) {
        socket.emit('error-message', { message: added.error })
        return
      }
      if (!added.created) return
      io.to(roomId).emit('file-metadata', { fileMetadata: stored, senderSocketId: socket.id })
    }))

    socket.on('file-delete', guard((raw: unknown) => {
      const payload = asRecord(raw)
      if (!payload) return
      if (!fileLimiter.allow(`del:${ip}`)) return
      const { roomId, fileId } = payload
      if (!isValidRoomCode(roomId) || !socket.rooms.has(roomId)) return
      if (typeof fileId !== 'string' || fileId.length === 0 || fileId.length > 36) return
      const room = rooms.get(roomId)
      if (!room) return
      const file = room.files.find((item) => item.id === fileId)
      if (!file) return
      // The sender owns the entry while still connected. If the sender left,
      // any remaining room member may clean the stale entry up.
      if (file.senderSocketId !== socket.id && room.sockets.has(file.senderSocketId)) {
        socket.emit('error-message', { message: 'Only the sender can remove this file.' })
        return
      }
      if (!rooms.removeFile(roomId, fileId)) return
      io.to(roomId).emit('file-delete', fileId)
    }))

    socket.on('disconnect', () => {
      const leftRooms = rooms.leave(socket.id)
      for (const roomId of leftRooms) {
        socket.to(roomId).emit('user-left', socket.id)
      }
      log(`Disconnected ${socket.id}`)
    })

    function relaySignal(
      from: Socket,
      clientIp: string,
      payload: Record<string, unknown>,
      event: 'webrtc-offer' | 'webrtc-answer' | 'webrtc-ice-candidate',
      data: Record<string, unknown>,
    ): void {
      if (!signalLimiter.allow(clientIp)) return
      const { roomId, targetSocketId } = payload
      if (!isValidRoomCode(roomId) || !from.rooms.has(roomId)) return
      if (typeof targetSocketId !== 'string' || targetSocketId === from.id) return
      const target = io.sockets.sockets.get(targetSocketId)
      if (!inSameRoom(from, target, roomId)) return
      target!.emit(event, data)
    }
  })
}
