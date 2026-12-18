import type { Socket } from 'socket.io-client'
import { getIceServers } from './ice-servers.ts'
import { MAX_FILE_SIZE_BYTES, type FileMetadata } from '../types.ts'

const CHUNK_SIZE = 16 * 1024
const BUFFER_HIGH = 8 * 1024 * 1024
const FILE_ID_LENGTH = 36
const CHUNK_HEADER = 1 + FILE_ID_LENGTH + 1
const PEER_RETRY_LIMIT = 3
const PEER_RETRY_BASE_DELAY_MS = 1_500
const MAX_FILE_NAME_LENGTH = 255
const MAX_FILE_TYPE_LENGTH = 200
const MAX_ICE_QUEUE = 100
function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

type ControlMessage =
  | { type: 'metadata'; metadata: FileMetadata }
  | { type: 'complete'; fileId: string }

type LocalSdp = { type: RTCSdpType; sdp: string }
type LocalCandidate = {
  candidate: string
  sdpMid?: string | null
  sdpMLineIndex?: number | null
  usernameFragment?: string | null
}

export type MeshCallbacks = {
  onPeerState: (connectedPeers: number, label: string) => void
  onFileMetadata: (metadata: FileMetadata, peerId: string) => void
  onFileChunk: (fileId: string, data: ArrayBuffer, peerId: string) => void
  onFileComplete: (fileId: string, peerId: string) => void
  onChannelOpen?: (peerId: string) => void
}

type PeerLink = {
  id: string
  pc: RTCPeerConnection
  channel: RTCDataChannel | null
  iceQueue: Array<RTCIceCandidateInit>
  remoteReady: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isValidMetadata(value: unknown): value is FileMetadata {
  if (!isRecord(value)) return false
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    value.id.length <= FILE_ID_LENGTH &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    value.name.length <= MAX_FILE_NAME_LENGTH &&
    !hasControlChars(value.name) &&
    typeof value.size === 'number' &&
    Number.isFinite(value.size) &&
    value.size >= 0 &&
    value.size <= MAX_FILE_SIZE_BYTES &&
    typeof value.type === 'string' &&
    value.type.length <= MAX_FILE_TYPE_LENGTH &&
    typeof value.senderSocketId === 'string'
  )
}

function isValidSdp(value: unknown): value is LocalSdp {
  if (!isRecord(value)) return false
  const type = value.type
  if (type !== 'offer' && type !== 'answer' && type !== 'pranswer' && type !== 'rollback') {
    return false
  }
  return typeof value.sdp === 'string' && value.sdp.length <= 100_000
}

function isValidCandidate(value: unknown): value is LocalCandidate {
  if (!isRecord(value)) return false
  if (typeof value.candidate !== 'string' || value.candidate.length > 4_096) return false
  if (
    value.sdpMid !== undefined &&
    value.sdpMid !== null &&
    (typeof value.sdpMid !== 'string' || value.sdpMid.length > 128)
  ) {
    return false
  }
  if (
    value.sdpMLineIndex !== undefined &&
    value.sdpMLineIndex !== null &&
    (typeof value.sdpMLineIndex !== 'number' || !Number.isFinite(value.sdpMLineIndex))
  ) {
    return false
  }
  if (
    value.usernameFragment !== undefined &&
    value.usernameFragment !== null &&
    (typeof value.usernameFragment !== 'string' || value.usernameFragment.length > 256)
  ) {
    return false
  }
  return true
}

function encodeChunk(fileId: string, progress: number, payload: ArrayBuffer): ArrayBuffer {
  const body = new Uint8Array(payload)
  const out = new Uint8Array(CHUNK_HEADER + body.byteLength)
  out[0] = 1
  const id = fileId.padEnd(FILE_ID_LENGTH, ' ').slice(0, FILE_ID_LENGTH)
  for (let i = 0; i < FILE_ID_LENGTH; i += 1) {
    out[1 + i] = id.charCodeAt(i)
  }
  out[1 + FILE_ID_LENGTH] = Math.max(0, Math.min(100, progress))
  out.set(body, CHUNK_HEADER)
  return out.buffer
}

function decodeChunk(buffer: ArrayBuffer): { fileId: string; payload: ArrayBuffer } | null {
  if (buffer.byteLength < CHUNK_HEADER) return null
  const view = new Uint8Array(buffer)
  if (view[0] !== 1) return null
  let fileId = ''
  for (let i = 0; i < FILE_ID_LENGTH; i += 1) {
    fileId += String.fromCharCode(view[1 + i])
  }
  return {
    fileId: fileId.trim(),
    payload: buffer.slice(CHUNK_HEADER),
  }
}

function shouldInitiate(localId: string, remoteId: string): boolean {
  return localId > remoteId
}

async function waitForBuffer(channel: RTCDataChannel): Promise<void> {
  while (channel.readyState === 'open' && channel.bufferedAmount > BUFFER_HIGH) {
    await new Promise<void>((resolve) => {
      const cleanup = () => {
        channel.removeEventListener('bufferedamountlow', onLow)
        channel.removeEventListener('close', onClose)
      }
      const onLow = () => {
        cleanup()
        resolve()
      }
      const onClose = () => {
        cleanup()
        resolve()
      }
      channel.addEventListener('bufferedamountlow', onLow)
      channel.addEventListener('close', onClose)
    })
  }
}

export class WebRTCMesh {
  private readonly peers = new Map<string, PeerLink>()
  private readonly retryAttempts = new Map<string, number>()
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly inFlight = new Map<string, Promise<boolean>>()
  private readonly socket: Socket
  private readonly roomId: string
  private readonly callbacks: MeshCallbacks
  private localId: string
  private disposed = false

  constructor(socket: Socket, roomId: string, callbacks: MeshCallbacks) {
    this.socket = socket
    this.roomId = roomId
    this.callbacks = callbacks
    this.localId = socket.id ?? ''
    this.bindSignaling()
  }

  private bindSignaling(): void {
    this.socket.on('webrtc-offer', this.onOffer)
    this.socket.on('webrtc-answer', this.onAnswer)
    this.socket.on('webrtc-ice-candidate', this.onRemoteIce)
    this.socket.on('disconnect', this.onSocketDisconnect)
  }

  async connectToKnownPeers(peerIds: string[]): Promise<void> {
    this.localId = this.socket.id ?? this.localId
    await Promise.all(
      peerIds.filter((id) => id !== this.localId).map((id) => this.ensurePeer(id)),
    )
  }

  async handleUserJoined(peerId: string): Promise<void> {
    await this.ensurePeer(peerId)
  }

  handleUserLeft(peerId: string): void {
    this.cancelPeerRetry(peerId)
    this.closePeer(peerId)
    this.emitPeerState()
  }

  /** Drop every peer link. Called when the socket reconnects with a new id. */
  resetPeers(): void {
    for (const peerId of [...this.retryTimers.keys()]) this.cancelPeerRetry(peerId)
    for (const id of [...this.peers.keys()]) this.closePeer(id)
    this.retryAttempts.clear()
    this.inFlight.clear()
    this.emitPeerState()
  }

  private async ensurePeer(peerId: string): Promise<PeerLink | null> {
    this.localId = this.socket.id ?? this.localId
    if (this.disposed || peerId === this.localId) return null
    const existing = this.peers.get(peerId)
    if (existing) return existing

    const pc = new RTCPeerConnection({ iceServers: getIceServers() })
    const link: PeerLink = {
      id: peerId,
      pc,
      channel: null,
      iceQueue: [],
      remoteReady: false,
    }
    this.peers.set(peerId, link)
    this.setupPeer(link)

    if (shouldInitiate(this.localId, peerId)) {
      try {
        const channel = pc.createDataChannel('files', { ordered: true })
        this.attachChannel(link, channel)
        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)
        this.socket.emit('webrtc-offer', {
          roomId: this.roomId,
          offer,
          targetSocketId: peerId,
        })
      } catch (error) {
        console.error('Failed to create offer', error)
        this.closePeer(peerId)
        return null
      }
    }

    this.emitPeerState()
    return link
  }

  private setupPeer(link: PeerLink): void {
    link.pc.onicecandidate = (event) => {
      if (!event.candidate) return
      this.socket.emit('webrtc-ice-candidate', {
        roomId: this.roomId,
        candidate: event.candidate,
        targetSocketId: link.id,
      })
    }

    link.pc.onconnectionstatechange = () => {
      if (this.peers.get(link.id) !== link) return
      const state = link.pc.connectionState
      if (state === 'connected') {
        this.retryAttempts.delete(link.id)
      } else if (state === 'failed') {
        this.schedulePeerRetry(link.id)
      } else if (state === 'closed') {
        this.closePeer(link.id)
      }
      this.emitPeerState()
    }

    link.pc.ondatachannel = (event) => {
      this.attachChannel(link, event.channel)
    }
  }

  /**
   * ICE gave up on this peer. Tear the link down and rebuild it from scratch
   * a bounded number of times instead of staying broken until a page reload.
   */
  private schedulePeerRetry(peerId: string): void {
    if (this.disposed || this.retryTimers.has(peerId)) return
    const attempts = (this.retryAttempts.get(peerId) ?? 0) + 1
    if (attempts > PEER_RETRY_LIMIT) {
      this.closePeer(peerId)
      this.emitPeerState()
      return
    }
    this.retryAttempts.set(peerId, attempts)
    this.closePeer(peerId)
    this.emitPeerState()
    const timer = setTimeout(() => {
      this.retryTimers.delete(peerId)
      if (this.disposed) return
      void this.ensurePeer(peerId)
    }, PEER_RETRY_BASE_DELAY_MS * attempts)
    this.retryTimers.set(peerId, timer)
  }

  private cancelPeerRetry(peerId: string): void {
    const timer = this.retryTimers.get(peerId)
    if (timer) {
      clearTimeout(timer)
      this.retryTimers.delete(peerId)
    }
    this.retryAttempts.delete(peerId)
  }

  private attachChannel(link: PeerLink, channel: RTCDataChannel): void {
    if (link.channel && link.channel !== channel) link.channel.close()
    channel.binaryType = 'arraybuffer'
    channel.bufferedAmountLowThreshold = 1024 * 1024
    link.channel = channel
    channel.onmessage = (event) => {
      this.handleChannelMessage(link.id, event.data)
    }
    channel.onopen = () => {
      this.retryAttempts.delete(link.id)
      this.emitPeerState()
      this.callbacks.onChannelOpen?.(link.id)
    }
    channel.onclose = () => this.emitPeerState()
  }

  private handleChannelMessage(peerId: string, data: unknown): void {
    if (typeof data === 'string') {
      try {
        const raw: unknown = JSON.parse(data)
        if (!isRecord(raw)) return
        if (
          raw.type === 'metadata' &&
          isValidMetadata(raw.metadata) &&
          raw.metadata.senderSocketId === peerId
        ) {
          this.callbacks.onFileMetadata(raw.metadata, peerId)
        } else if (
          raw.type === 'complete' &&
          typeof raw.fileId === 'string' &&
          raw.fileId.length > 0 &&
          raw.fileId.length <= FILE_ID_LENGTH
        ) {
          this.callbacks.onFileComplete(raw.fileId, peerId)
        }
      } catch (error) {
        console.error('Invalid control message', error)
      }
      return
    }

    if (data instanceof ArrayBuffer) {
      const chunk = decodeChunk(data)
      if (chunk) this.callbacks.onFileChunk(chunk.fileId, chunk.payload, peerId)
    }
  }

  private onOffer = async (raw: unknown): Promise<void> => {
    if (!isRecord(raw) || !isValidSdp(raw.offer) || typeof raw.senderSocketId !== 'string') {
      return
    }
    const senderSocketId = raw.senderSocketId
    const offer = raw.offer
    try {
      const existing = this.peers.get(senderSocketId)
      if (
        existing &&
        (existing.pc.connectionState === 'failed' ||
          existing.pc.connectionState === 'closed' ||
          existing.pc.signalingState === 'closed')
      ) {
        this.cancelPeerRetry(senderSocketId)
        this.closePeer(senderSocketId)
      }
      const link = await this.ensurePeer(senderSocketId)
      if (!link) return
      if (link.pc.signalingState !== 'stable' && link.pc.signalingState !== 'have-local-offer') {
        return
      }
      await link.pc.setRemoteDescription(new RTCSessionDescription(offer))
      link.remoteReady = true
      await this.flushIce(link)
      const answer = await link.pc.createAnswer()
      await link.pc.setLocalDescription(answer)
      this.socket.emit('webrtc-answer', {
        roomId: this.roomId,
        answer,
        targetSocketId: senderSocketId,
      })
    } catch (error) {
      console.error('Failed to handle offer', error)
      this.closePeer(senderSocketId)
    }
  }

  private onAnswer = async (raw: unknown): Promise<void> => {
    if (!isRecord(raw) || !isValidSdp(raw.answer) || typeof raw.senderSocketId !== 'string') {
      return
    }
    const senderSocketId = raw.senderSocketId
    const answer = raw.answer
    const link = this.peers.get(senderSocketId)
    if (!link) return
    try {
      if (link.pc.signalingState !== 'have-local-offer') return
      await link.pc.setRemoteDescription(new RTCSessionDescription(answer))
      link.remoteReady = true
      await this.flushIce(link)
    } catch (error) {
      console.error('Failed to handle answer', error)
      this.closePeer(senderSocketId)
    }
  }

  private onRemoteIce = async (raw: unknown): Promise<void> => {
    if (!isRecord(raw) || !isValidCandidate(raw.candidate) || typeof raw.senderSocketId !== 'string') {
      return
    }
    const senderSocketId = raw.senderSocketId
    const candidate: LocalCandidate = raw.candidate
    const link = this.peers.get(senderSocketId)
    if (!link) return
    if (!link.remoteReady) {
      if (link.iceQueue.length < MAX_ICE_QUEUE) {
        link.iceQueue.push({
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid ?? null,
          sdpMLineIndex: candidate.sdpMLineIndex ?? null,
          usernameFragment: candidate.usernameFragment ?? null,
        })
      }
      return
    }
    try {
      await link.pc.addIceCandidate(new RTCIceCandidate(candidate))
    } catch (error) {
      console.error('Failed to add ICE candidate', error)
    }
  }

  private async flushIce(link: PeerLink): Promise<void> {
    const queued = link.iceQueue.splice(0)
    for (const candidate of queued) {
      try {
        await link.pc.addIceCandidate(new RTCIceCandidate(candidate))
      } catch (error) {
        console.error('Failed to add queued ICE candidate', error)
      }
    }
  }

  private onSocketDisconnect = (): void => {
    this.resetPeers()
  }

  openChannels(): RTCDataChannel[] {
    return [...this.peers.values()]
      .map((peer) => peer.channel)
      .filter((channel): channel is RTCDataChannel => channel?.readyState === 'open')
  }

  openPeerIds(): string[] {
    return [...this.peers.entries()]
      .filter(([, peer]) => peer.channel?.readyState === 'open')
      .map(([id]) => id)
  }

  connectedPeerCount(): number {
    return [...this.peers.values()].filter((peer) => peer.pc.connectionState === 'connected').length
  }

  channelFor(peerId: string): RTCDataChannel | null {
    const channel = this.peers.get(peerId)?.channel
    return channel?.readyState === 'open' ? channel : null
  }

  private sendToChannel(
    peerId: string,
    channel: RTCDataChannel,
    file: File,
    fileId: string,
  ): Promise<boolean> {
    return (async () => {
      try {
        if (channel.readyState !== 'open') return false
        const metadata: FileMetadata = {
          id: fileId,
          name: file.name,
          size: file.size,
          type: file.type || 'application/octet-stream',
          senderSocketId: this.socket.id ?? '',
        }
        const control = JSON.stringify({ type: 'metadata', metadata } satisfies ControlMessage)
        const complete = JSON.stringify({ type: 'complete', fileId } satisfies ControlMessage)
        channel.send(control)
        let offset = 0
        while (offset < file.size) {
          if (channel.readyState !== 'open') return false
          const slice = file.slice(offset, offset + CHUNK_SIZE)
          const payload = await slice.arrayBuffer()
          if (payload.byteLength === 0) break
          offset += payload.byteLength
          const progress = Math.min(100, Math.round((offset / file.size) * 100))
          const packet = encodeChunk(fileId, progress, payload)
          await waitForBuffer(channel)
          // The channel can close while we wait for the buffer to drain.
          if (channel.readyState !== 'open') return false
          channel.send(packet)
        }
        if (channel.readyState !== 'open') return false
        channel.send(complete)
        return true
      } catch (error) {
        console.error(`Failed to send file to peer ${peerId}`, error)
        return false
      }
    })()
  }

  /**
   * Send a file to one peer or to every open peer. Returns the ids of peers
   * that received the complete message. Concurrent sends of the same file to
   * the same peer share one in-flight transfer instead of interleaving chunks.
   */
  async sendFile(
    file: File,
    fileId: string,
    options: { peerId?: string; announce?: boolean } = {},
  ): Promise<string[]> {
    const targets: Array<{ peerId: string; channel: RTCDataChannel }> = []
    if (options.peerId) {
      const channel = this.channelFor(options.peerId)
      if (!channel) throw new Error('No peer is connected yet')
      targets.push({ peerId: options.peerId, channel })
    } else {
      for (const [peerId, peer] of this.peers) {
        if (peer.channel?.readyState === 'open') {
          targets.push({ peerId, channel: peer.channel })
        }
      }
      if (targets.length === 0) throw new Error('No peer is connected yet')
    }

    if (options.announce !== false) {
      const metadata: FileMetadata = {
        id: fileId,
        name: file.name,
        size: file.size,
        type: file.type || 'application/octet-stream',
        senderSocketId: this.socket.id ?? '',
      }
      this.socket.emit('file-metadata', { roomId: this.roomId, fileMetadata: metadata })
    }

    const results = await Promise.all(
      targets.map(({ peerId, channel }) => {
        const key = `${peerId}:${fileId}`
        const existing = this.inFlight.get(key)
        if (existing) return existing
        const promise = this.sendToChannel(peerId, channel, file, fileId)
        this.inFlight.set(key, promise)
        void promise.finally(() => {
          if (this.inFlight.get(key) === promise) this.inFlight.delete(key)
        })
        return promise
      }),
    )
    return targets.filter((_, index) => results[index]).map((target) => target.peerId)
  }

  private emitPeerState(): void {
    const connected = this.connectedPeerCount()
    const open = this.openChannels().length
    const label =
      connected > 0 && open > 0
        ? `connected (${connected})`
        : this.peers.size > 0
          ? 'connecting'
          : 'waiting for peer'
    this.callbacks.onPeerState(connected, label)
  }

  private closePeer(peerId: string): void {
    const link = this.peers.get(peerId)
    if (!link) return
    this.peers.delete(peerId)
    link.channel?.close()
    link.pc.close()
  }

  cleanup(): void {
    this.disposed = true
    for (const peerId of [...this.retryTimers.keys()]) this.cancelPeerRetry(peerId)
    this.socket.off('webrtc-offer', this.onOffer)
    this.socket.off('webrtc-answer', this.onAnswer)
    this.socket.off('webrtc-ice-candidate', this.onRemoteIce)
    this.socket.off('disconnect', this.onSocketDisconnect)
    for (const id of [...this.peers.keys()]) this.closePeer(id)
    this.inFlight.clear()
  }
}
