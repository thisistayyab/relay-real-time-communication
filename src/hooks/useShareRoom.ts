import { useCallback, useEffect, useRef, useState } from 'react'
import { io, type Socket } from 'socket.io-client'
import { WebRTCMesh } from '../lib/webrtc-mesh.ts'
import { generateFileId, isValidRoomCode } from '../lib/room-code.ts'
import {
  MAX_FILE_SIZE_BYTES,
  MAX_FILES_PER_ROOM,
  MAX_TEXT_LENGTH,
  type FileMetadata,
  type SharedFile,
} from '../types.ts'

type RoomSnapshot = {
  text?: unknown
  files?: unknown
  peers?: unknown
}

const MAX_TOTAL_BUFFER_BYTES = 400 * 1024 * 1024

function revokeUrl(url?: string): void {
  if (url) URL.revokeObjectURL(url)
}

export function useShareRoom(roomCode: string) {
  const [text, setText] = useState('')
  const [files, setFiles] = useState<SharedFile[]>([])
  const [isConnected, setIsConnected] = useState(false)
  const [connectionStatus, setConnectionStatus] = useState('Connecting…')
  const [peerLabel, setPeerLabel] = useState('waiting for peer')
  const [connectedPeers, setConnectedPeers] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const socketRef = useRef<Socket | null>(null)
  const meshRef = useRef<WebRTCMesh | null>(null)
  const localFilesRef = useRef(new Map<string, File>())
  const deliveredRef = useRef(new Map<string, Set<string>>())
  const objectUrlsRef = useRef(new Set<string>())
  const filesCountRef = useRef(0)
  const buffersRef = useRef(
    new Map<string, { chunks: ArrayBuffer[]; received: number; meta: FileMetadata }>(),
  )
  const bufferedBytesRef = useRef(0)
  const fileOwnersRef = useRef(new Map<string, string>())
  const textTimerRef = useRef<number | null>(null)
  const copiedTimerRef = useRef<number | null>(null)
  const valid = isValidRoomCode(roomCode)

  useEffect(() => {
    filesCountRef.current = files.length
  }, [files.length])

  useEffect(() => {
    if (!valid) return

    const socket = io({
      transports: ['websocket', 'polling'],
      autoConnect: true,
      reconnectionDelayMax: 5_000,
    })
    socketRef.current = socket

    const trackUrl = (url: string) => {
      objectUrlsRef.current.add(url)
      return url
    }

    const resetBuffer = (fileId: string) => {
      const buffer = buffersRef.current.get(fileId)
      if (!buffer) return
      buffersRef.current.delete(fileId)
      bufferedBytesRef.current = Math.max(0, bufferedBytesRef.current - buffer.received)
    }

    const mesh = new WebRTCMesh(socket, roomCode, {
      onPeerState: (count, label) => {
        setConnectedPeers(count)
        setPeerLabel(label)
      },
      onFileMetadata: (metadata, peerId) => {
        // The channel metadata must identify the peer that sent it, and files
        // that already exist (including local uploads) are never re-opened.
        if (metadata.senderSocketId !== peerId) return
        if (fileOwnersRef.current.has(metadata.id) || localFilesRef.current.has(metadata.id)) {
          return
        }
        fileOwnersRef.current.set(metadata.id, peerId)
        buffersRef.current.set(metadata.id, { chunks: [], received: 0, meta: metadata })
        setFiles((current) => {
          if (current.some((file) => file.id === metadata.id)) return current
          return [...current, { ...metadata, progress: 0, status: 'downloading' }]
        })
      },
      onFileChunk: (fileId, data, peerId) => {
        if (fileOwnersRef.current.get(fileId) !== peerId) return
        const buffer = buffersRef.current.get(fileId)
        if (!buffer) return
        const nextReceived = buffer.received + data.byteLength
        if (nextReceived > buffer.meta.size) return
        if (bufferedBytesRef.current + data.byteLength > MAX_TOTAL_BUFFER_BYTES) return
        buffer.chunks.push(data)
        buffer.received = nextReceived
        bufferedBytesRef.current += data.byteLength
        const progress =
          buffer.meta.size > 0
            ? Math.min(100, Math.round((nextReceived / buffer.meta.size) * 100))
            : 100
        setFiles((current) =>
          current.map((file) =>
            file.id === fileId ? { ...file, progress, status: 'downloading' as const } : file,
          ),
        )
      },
      onFileComplete: (fileId, peerId) => {
        if (fileOwnersRef.current.get(fileId) !== peerId) return
        const buffer = buffersRef.current.get(fileId)
        if (!buffer) return
        if (buffer.received !== buffer.meta.size) return
        const blob = new Blob(buffer.chunks, {
          type: buffer.meta.type || 'application/octet-stream',
        })
        const blobUrl = trackUrl(URL.createObjectURL(blob))
        buffersRef.current.delete(fileId)
        bufferedBytesRef.current = Math.max(0, bufferedBytesRef.current - buffer.received)
        setFiles((current) =>
          current.map((file) => {
            if (file.id !== fileId) return file
            if (file.blobUrl) {
              revokeUrl(file.blobUrl)
              objectUrlsRef.current.delete(file.blobUrl)
            }
            return { ...file, blobUrl, progress: 100, status: 'completed' as const }
          }),
        )
      },
      onChannelOpen: (peerId) => {
        void (async () => {
          for (const [fileId, file] of localFilesRef.current) {
            const delivered = deliveredRef.current.get(fileId) ?? new Set<string>()
            if (delivered.has(peerId)) continue
            try {
              const sent = await mesh.sendFile(file, fileId, { peerId, announce: false })
              if (sent.includes(peerId)) {
                delivered.add(peerId)
                deliveredRef.current.set(fileId, delivered)
              }
            } catch (sendError) {
              console.error('Failed to send file to new peer', sendError)
            }
          }
        })()
      },
    })
    meshRef.current = mesh

    socket.on('connect', () => {
      setIsConnected(true)
      setConnectionStatus('Connected')
      setError(null)
      socket.emit('join-room', roomCode)
    })

    socket.on('disconnect', () => {
      setIsConnected(false)
      setConnectionStatus('Disconnected')
      setPeerLabel('disconnected')
      setConnectedPeers(0)
    })

    socket.on('connect_error', () => {
      setConnectionStatus('Reconnecting…')
      setError('Lost contact with the relay server. Retrying. If it just went to sleep, this can take up to a minute.')
    })

    socket.on('error-message', (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return
      const message = (raw as { message?: unknown }).message
      if (typeof message === 'string' && message) setError(message)
    })

    socket.on('room-state', (state: unknown) => {
      if (!state || typeof state !== 'object') return
      const snapshot = state as RoomSnapshot
      setText(typeof snapshot.text === 'string' ? snapshot.text : '')
      const serverFiles = Array.isArray(snapshot.files)
        ? (snapshot.files as FileMetadata[])
        : []
      const serverIds = new Set(serverFiles.map((file) => file.id))

      for (const meta of serverFiles) {
        if (localFilesRef.current.has(meta.id)) continue
        if (!fileOwnersRef.current.has(meta.id)) {
          fileOwnersRef.current.set(meta.id, meta.senderSocketId)
          if (!buffersRef.current.has(meta.id)) {
            buffersRef.current.set(meta.id, { chunks: [], received: 0, meta })
          }
        }
      }

      setFiles((current) => {
        const next: SharedFile[] = []
        for (const meta of serverFiles) {
          const existing = current.find((file) => file.id === meta.id)
          // Keep completed files (and their blob URLs) intact on reconnect.
          if (existing) next.push(existing)
          else next.push({ ...meta, progress: 0, status: 'downloading' })
        }
        const seen = new Set(next.map((file) => file.id))
        for (const file of current) {
          if (file.local && !seen.has(file.id)) next.unshift(file)
          if (!file.local && !serverIds.has(file.id)) {
            if (file.blobUrl) {
              revokeUrl(file.blobUrl)
              objectUrlsRef.current.delete(file.blobUrl)
            }
            resetBuffer(file.id)
            fileOwnersRef.current.delete(file.id)
            deliveredRef.current.delete(file.id)
          }
        }
        return next
      })

      const peers = Array.isArray(snapshot.peers)
        ? snapshot.peers.filter((id): id is string => typeof id === 'string')
        : []
      void mesh.connectToKnownPeers(peers).catch((connectError) => {
        console.error('Failed to connect to peers', connectError)
      })
    })

    socket.on('text-update', (next: unknown) => {
      if (typeof next === 'string') setText(next)
    })

    socket.on('user-joined', (socketId: unknown) => {
      if (typeof socketId !== 'string') return
      void mesh.handleUserJoined(socketId).catch((joinError) => {
        console.error('Failed to add peer', joinError)
      })
    })

    socket.on('user-left', (socketId: unknown) => {
      if (typeof socketId === 'string') mesh.handleUserLeft(socketId)
    })

    socket.on('file-metadata', (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return
      const fileMetadata = (raw as { fileMetadata?: unknown }).fileMetadata
      if (!fileMetadata || typeof fileMetadata !== 'object') return
      const metadata = fileMetadata as FileMetadata
      if (metadata.senderSocketId === socket.id) return
      if (fileOwnersRef.current.has(metadata.id) || localFilesRef.current.has(metadata.id)) {
        return
      }
      fileOwnersRef.current.set(metadata.id, metadata.senderSocketId)
      if (!buffersRef.current.has(metadata.id)) {
        buffersRef.current.set(metadata.id, { chunks: [], received: 0, meta: metadata })
      }
      setFiles((current) => {
        if (current.some((file) => file.id === metadata.id)) return current
        return [...current, { ...metadata, progress: 0, status: 'downloading' }]
      })
    })

    socket.on('file-delete', (fileId: unknown) => {
      if (typeof fileId !== 'string') return
      resetBuffer(fileId)
      localFilesRef.current.delete(fileId)
      deliveredRef.current.delete(fileId)
      fileOwnersRef.current.delete(fileId)
      setFiles((current) => {
        const target = current.find((file) => file.id === fileId)
        if (target?.blobUrl) {
          revokeUrl(target.blobUrl)
          objectUrlsRef.current.delete(target.blobUrl)
        }
        return current.filter((file) => file.id !== fileId)
      })
    })

    const objectUrls = objectUrlsRef.current
    const localFiles = localFilesRef.current
    const delivered = deliveredRef.current
    const buffers = buffersRef.current
    const fileOwners = fileOwnersRef.current

    return () => {
      if (textTimerRef.current) window.clearTimeout(textTimerRef.current)
      if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current)
      mesh.cleanup()
      meshRef.current = null
      socket.removeAllListeners()
      socket.disconnect()
      socketRef.current = null
      for (const url of objectUrls) revokeUrl(url)
      objectUrls.clear()
      localFiles.clear()
      delivered.clear()
      buffers.clear()
      fileOwners.clear()
      bufferedBytesRef.current = 0
    }
  }, [roomCode, valid])

  const updateText = useCallback(
    (next: string) => {
      if (next.length > MAX_TEXT_LENGTH) {
        setError(`Text cannot exceed ${MAX_TEXT_LENGTH.toLocaleString()} characters.`)
        return
      }
      setText(next)
      setError(null)
      if (textTimerRef.current) window.clearTimeout(textTimerRef.current)
      textTimerRef.current = window.setTimeout(() => {
        const socket = socketRef.current
        if (socket?.connected) {
          socket.emit('text-update', { roomId: roomCode, text: next })
        }
      }, 80)
    },
    [roomCode],
  )

  const uploadFiles = useCallback(
    async (selected: FileList | File[]) => {
      const socket = socketRef.current
      const mesh = meshRef.current
      if (!socket?.connected || !mesh) {
        setError('Connect to the room before sharing files.')
        return
      }

      for (const file of Array.from(selected)) {
        if (file.size > MAX_FILE_SIZE_BYTES) {
          setError(`${file.name} is larger than 100 MB.`)
          continue
        }
        if (filesCountRef.current >= MAX_FILES_PER_ROOM) {
          setError('This room already has the maximum number of files.')
          break
        }

        const fileId = generateFileId()
        const blobUrl = URL.createObjectURL(file)
        objectUrlsRef.current.add(blobUrl)
        localFilesRef.current.set(fileId, file)
        filesCountRef.current += 1
        const hasPeers = mesh.openChannels().length > 0
        const metadata: FileMetadata = {
          id: fileId,
          name: file.name,
          size: file.size,
          type: file.type || 'application/octet-stream',
          senderSocketId: socket.id ?? '',
        }
        setFiles((current) => [
          ...current,
          {
            ...metadata,
            progress: hasPeers ? 0 : 100,
            status: hasPeers ? 'uploading' : 'completed',
            blobUrl,
            local: true,
          },
        ])

        socket.emit('file-metadata', { roomId: roomCode, fileMetadata: metadata })

        if (!hasPeers) continue

        try {
          const deliveredPeers = await mesh.sendFile(file, fileId, { announce: false })
          deliveredRef.current.set(fileId, new Set(deliveredPeers))
          setFiles((current) =>
            current.map((item) =>
              item.id === fileId
                ? deliveredPeers.length > 0
                  ? { ...item, progress: 100, status: 'completed' as const, error: undefined }
                  : { ...item, status: 'error' as const, error: 'Transfer failed' }
                : item,
            ),
          )
        } catch (sendError) {
          console.error(sendError)
          setFiles((current) =>
            current.map((item) =>
              item.id === fileId
                ? { ...item, status: 'error' as const, error: 'Transfer failed' }
                : item,
            ),
          )
        }
      }
    },
    [roomCode],
  )

  const deleteFile = useCallback(
    (fileId: string) => {
      const socket = socketRef.current
      if (!socket?.connected) return
      socket.emit('file-delete', { roomId: roomCode, fileId })
    },
    [roomCode],
  )

  const copyShareLink = useCallback(async () => {
    const link = `${window.location.origin}/r/${roomCode}`
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
      if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setError('Could not copy the link. Copy it from the address bar.')
    }
  }, [roomCode])

  return {
    valid,
    text,
    files,
    isConnected,
    connectionStatus,
    peerLabel,
    connectedPeers,
    error,
    copied,
    updateText,
    uploadFiles,
    deleteFile,
    copyShareLink,
  }
}
