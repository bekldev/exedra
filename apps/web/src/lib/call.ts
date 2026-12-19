import E2EEWorker from 'livekit-client/e2ee-worker?worker'
import type {
  CallJoinResponse,
  CallLimits,
  CallParticipant,
  PullResponse,
  TrackKind,
} from '@exedra/protocol'
import type { Engine } from './engine.ts'
import type { SpaceClient } from './space.ts'
import { store } from './store.ts'

const KEYRING_SIZE = 16
const HEARTBEAT_MS = 20_000

declare global {
  interface RTCRtpSender {
    createEncodedStreams?: () => { readable: ReadableStream; writable: WritableStream }
  }
  interface RTCRtpReceiver {
    createEncodedStreams?: () => { readable: ReadableStream; writable: WritableStream }
  }
}

function hasScriptTransform(): boolean {
  return typeof RTCRtpScriptTransform === 'function'
}

function hasLegacyStreams(): boolean {
  return typeof RTCRtpSender !== 'undefined' && 'createEncodedStreams' in RTCRtpSender.prototype
}

/** Calls are only offered where frames can be encrypted before they leave the browser. */
export function callsSupported(): boolean {
  return typeof RTCPeerConnection !== 'undefined' && (hasScriptTransform() || hasLegacyStreams())
}

export interface RemoteTile {
  mid: string
  mdid: string
  kind: TrackKind
  stream: MediaStream
}

export interface CallSnapshot {
  spaceId: string
  channelId: string
  joinedAt: number
  muted: boolean
  camera: MediaStream | null
  screen: MediaStream | null
  remote: RemoteTile[]
  error: string | null
}

type Listener = (s: CallSnapshot) => void

interface Sent {
  transceiver: RTCRtpTransceiver
  track: MediaStreamTrack
  stream: MediaStream
}

class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve()
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task)
    this.tail = next.catch(() => undefined)
    return next
  }
}

export class CallSession {
  private readonly pc: RTCPeerConnection
  private readonly worker: Worker
  private readonly legacy: boolean
  private readonly sent = new Map<TrackKind, Sent>()
  private readonly pulled = new Map<string, string>()
  private readonly midInfo = new Map<string, { mdid: string; kind: TrackKind }>()
  private readonly remote = new Map<string, RemoteTile>()
  private readonly negotiation = new SerialQueue()
  private readonly listeners = new Set<Listener>()
  private readonly keyed = new Set<string>()
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private unsubscribeStore: (() => void) | null = null
  private unsubscribeEpoch: (() => void) | null = null
  private muted = false
  private closed = false
  private error: string | null = null
  readonly joinedAt = Date.now()

  private readonly engine: Engine
  private readonly space: SpaceClient
  private readonly me: string
  readonly channelId: string
  private readonly joined: CallJoinResponse
  private readonly mic: MediaStreamTrack

  private constructor(
    engine: Engine,
    space: SpaceClient,
    channelId: string,
    joined: CallJoinResponse,
    mic: MediaStreamTrack,
  ) {
    this.engine = engine
    this.space = space
    this.me = space.mdid
    this.channelId = channelId
    this.joined = joined
    this.mic = mic
    this.legacy = !hasScriptTransform()
    const config: RTCConfiguration & { encodedInsertableStreams?: boolean } = {
      iceServers: joined.iceServers,
      bundlePolicy: 'max-bundle',
    }
    if (this.legacy) config.encodedInsertableStreams = true
    this.pc = new RTCPeerConnection(config)
    this.pc.ontrack = (ev) => this.onTrack(ev)
    this.worker = new E2EEWorker()
    this.worker.postMessage({
      kind: 'init',
      data: {
        keyProviderOptions: {
          sharedKey: false,
          ratchetSalt: 'exedra-call-v2',
          ratchetWindowSize: 0,
          failureTolerance: -1,
          keyringSize: KEYRING_SIZE,
          keySize: 128,
        },
        loglevel: 'warn',
      },
    })
    this.worker.postMessage({
      kind: 'enable',
      data: { participantIdentity: this.me, enabled: true, local: true },
    })
  }

  get limits(): CallLimits {
    return this.joined.limits
  }

  get spaceId(): string {
    return this.space.spaceId
  }

  static async join(engine: Engine, spaceId: string, channelId: string): Promise<CallSession> {
    if (!callsSupported()) throw new Error('unsupported')
    const space = engine.space(spaceId)
    if (!space) throw new Error('not_ready')
    if (!space.hasGroup()) {
      await space.sync()
      if (!space.hasGroup()) throw new Error('not_ready')
    }
    const media = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    const mic = media.getAudioTracks()[0]!
    let joined: CallJoinResponse
    try {
      joined = await space.call<CallJoinResponse>('POST', `/c/${channelId}/call/join`)
    } catch (err) {
      mic.stop()
      throw err
    }
    const session = new CallSession(engine, space, channelId, joined, mic)
    try {
      await session.start()
    } catch (err) {
      await session.leave()
      throw err
    }
    return session
  }

  private async start(): Promise<void> {
    await this.updateKeys()
    await this.publish('audio', this.mic, new MediaStream([this.mic]))
    this.heartbeat = setInterval(() => void this.beat(), HEARTBEAT_MS)
    this.unsubscribeEpoch = this.engine.onEpochChange((id) => {
      if (id === this.space.spaceId) void this.updateKeys()
    })
    let lastParticipants: CallParticipant[] | undefined
    const check = () => {
      const participants = store.get().calls[this.channelId]
      if (participants !== lastParticipants) {
        lastParticipants = participants
        void this.reconcile(participants ?? [])
      }
    }
    this.unsubscribeStore = store.subscribe(check)
    await this.reconcile(this.joined.participants)
    check()
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    listener(this.snapshot())
    return () => this.listeners.delete(listener)
  }

  snapshot(): CallSnapshot {
    return {
      spaceId: this.space.spaceId,
      channelId: this.channelId,
      joinedAt: this.joinedAt,
      muted: this.muted,
      camera: this.sent.get('video')?.stream ?? null,
      screen: this.sent.get('screen')?.stream ?? null,
      remote: [...this.remote.values()],
      error: this.error,
    }
  }

  private emit(): void {
    const snap = this.snapshot()
    this.listeners.forEach((l) => l(snap))
  }

  // ---------- Keys ----------

  private async setKey(mdid: string): Promise<void> {
    const derived = await this.space.callKey(this.channelId, mdid)
    if (!derived) return
    const material = await crypto.subtle.importKey(
      'raw',
      derived.key as Uint8Array<ArrayBuffer>,
      'HKDF',
      false,
      ['deriveBits', 'deriveKey'],
    )
    derived.key.fill(0)
    this.worker.postMessage({
      kind: 'setKey',
      data: {
        participantIdentity: mdid,
        isPublisher: mdid === this.me,
        key: material,
        keyIndex: derived.epoch % KEYRING_SIZE,
        updateCurrentKeyIndex: true,
      },
    })
    this.keyed.add(mdid)
  }

  private async updateKeys(): Promise<void> {
    const ids = new Set([this.me, ...this.keyed])
    for (const p of store.get().calls[this.channelId] ?? []) ids.add(p.mdid)
    for (const id of ids) await this.setKey(id)
  }

  // ---------- Transforms ----------

  private attachSender(sender: RTCRtpSender, kind: TrackKind): void {
    const options = {
      kind: 'encode',
      participantIdentity: this.me,
      trackId: `${this.me}-${kind}`,
      codec: kind === 'audio' ? undefined : 'vp8',
      hasPacketTrailer: false,
    }
    if (!this.legacy) {
      sender.transform = new RTCRtpScriptTransform(this.worker, options)
      return
    }
    const { readable, writable } = sender.createEncodedStreams!()
    this.worker.postMessage(
      { kind: 'encode', data: { ...options, readableStream: readable, writableStream: writable } },
      [readable as unknown as Transferable, writable as unknown as Transferable],
    )
  }

  private attachReceiver(
    receiver: RTCRtpReceiver,
    mdid: string,
    kind: TrackKind,
    mid: string,
  ): void {
    const options = {
      kind: 'decode',
      participantIdentity: mdid,
      trackId: `recv-${mid}`,
      codec: kind === 'audio' ? undefined : 'vp8',
      encrypted: true,
      hasPacketTrailer: false,
    }
    if (!this.legacy) {
      receiver.transform = new RTCRtpScriptTransform(this.worker, options)
      return
    }
    const { readable, writable } = receiver.createEncodedStreams!()
    this.worker.postMessage(
      { kind: 'decode', data: { ...options, readableStream: readable, writableStream: writable } },
      [readable as unknown as Transferable, writable as unknown as Transferable],
    )
  }

  // ---------- Publishing ----------

  private preferVp8(transceiver: RTCRtpTransceiver): void {
    const caps = RTCRtpSender.getCapabilities?.('video')
    if (!caps || typeof transceiver.setCodecPreferences !== 'function') return
    const vp8 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/vp8')
    const rest = caps.codecs.filter((c) => /rtx|red|ulpfec/i.test(c.mimeType))
    if (vp8.length > 0) transceiver.setCodecPreferences([...vp8, ...rest])
  }

  private publish(kind: TrackKind, track: MediaStreamTrack, stream: MediaStream): Promise<void> {
    return this.negotiation.run(async () => {
      const l = this.limits
      const encodings: RTCRtpEncodingParameters[] =
        kind === 'audio'
          ? [{ maxBitrate: l.audioBitrate }]
          : kind === 'video'
            ? [{ maxBitrate: l.videoBitrate, maxFramerate: l.videoMaxFramerate }]
            : [{ maxBitrate: l.screenBitrate, maxFramerate: l.screenMaxFramerate }]
      const transceiver = this.pc.addTransceiver(track, {
        direction: 'sendonly',
        sendEncodings: encodings,
      })
      if (kind !== 'audio') this.preferVp8(transceiver)
      this.attachSender(transceiver.sender, kind)
      const offer = await this.pc.createOffer()
      await this.pc.setLocalDescription(offer)
      const res = await this.space.call<{ sdp: string }>('POST', `/c/${this.channelId}/call/push`, {
        sdp: this.pc.localDescription!.sdp,
        tracks: [{ mid: transceiver.mid!, kind }],
      })
      await this.pc.setRemoteDescription({ type: 'answer', sdp: res.sdp })
      this.sent.set(kind, { transceiver, track, stream })
      this.emit()
    })
  }

  private unpublish(kind: TrackKind): Promise<void> {
    return this.negotiation.run(async () => {
      const sent = this.sent.get(kind)
      if (!sent) return
      this.sent.delete(kind)
      sent.track.stop()
      const mid = sent.transceiver.mid
      sent.transceiver.stop()
      const offer = await this.pc.createOffer()
      await this.pc.setLocalDescription(offer)
      const res = await this.space.call<{ sdp: string | null }>(
        'POST',
        `/c/${this.channelId}/call/close`,
        {
          mids: mid ? [mid] : [],
          sdp: this.pc.localDescription!.sdp,
        },
      )
      if (res.sdp) await this.pc.setRemoteDescription({ type: 'answer', sdp: res.sdp })
      this.emit()
    })
  }

  private async reportState(): Promise<void> {
    await this.space
      .call('POST', `/c/${this.channelId}/call/state`, {
        muted: this.muted,
        camera: this.sent.has('video'),
        screen: this.sent.has('screen'),
      })
      .catch(() => undefined)
  }

  async setMuted(muted: boolean): Promise<void> {
    this.muted = muted
    this.mic.enabled = !muted
    this.emit()
    await this.reportState()
  }

  async setCamera(on: boolean): Promise<void> {
    if (on === this.sent.has('video')) return
    if (on) {
      const l = this.limits
      const media = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: l.videoMaxWidth, max: l.videoMaxWidth },
          height: { ideal: l.videoMaxHeight, max: l.videoMaxHeight },
          frameRate: { max: l.videoMaxFramerate },
        },
      })
      const track = media.getVideoTracks()[0]!
      await this.publish('video', track, media)
    } else {
      await this.unpublish('video')
    }
    await this.reportState()
  }

  async setScreen(on: boolean): Promise<void> {
    if (on === this.sent.has('screen')) return
    if (on) {
      const l = this.limits
      const media = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { max: l.screenMaxWidth },
          height: { max: l.screenMaxHeight },
          frameRate: { max: l.screenMaxFramerate },
        },
        audio: false,
      })
      const track = media.getVideoTracks()[0]!
      track.onended = () => void this.setScreen(false)
      await this.publish('screen', track, media)
    } else {
      await this.unpublish('screen')
    }
    await this.reportState()
  }

  // ---------- Receiving ----------

  private reconcile(participants: CallParticipant[]): Promise<void> {
    return this.negotiation.run(async () => {
      if (this.closed) return
      const me = this.me
      for (const p of participants) if (!this.keyed.has(p.mdid)) await this.setKey(p.mdid)
      const wanted = new Map<string, { mdid: string; kind: TrackKind }>()
      for (const p of participants) {
        if (p.mdid === me) continue
        for (const kind of p.tracks) wanted.set(`${p.mdid}:${kind}`, { mdid: p.mdid, kind })
      }
      const gone = [...this.pulled.entries()].filter(([key]) => !wanted.has(key))
      if (gone.length > 0) {
        const mids = gone.map(([, mid]) => mid)
        for (const [key, mid] of gone) {
          this.pulled.delete(key)
          this.remote.delete(mid)
        }
        await this.space
          .call('POST', `/c/${this.channelId}/call/close`, { mids })
          .catch(() => undefined)
        this.emit()
      }
      const add = [...wanted.entries()].filter(([key]) => !this.pulled.has(key)).map(([, v]) => v)
      if (add.length === 0) return
      let res: PullResponse
      try {
        res = await this.space.call<PullResponse>('POST', `/c/${this.channelId}/call/pull`, {
          tracks: add,
        })
      } catch {
        return
      }
      for (const t of res.tracks) {
        this.midInfo.set(t.mid, { mdid: t.mdid, kind: t.kind })
        this.pulled.set(`${t.mdid}:${t.kind}`, t.mid)
      }
      if (res.sdp) {
        await this.pc.setRemoteDescription({ type: 'offer', sdp: res.sdp })
        const answer = await this.pc.createAnswer()
        await this.pc.setLocalDescription(answer)
        await this.space.call('POST', `/c/${this.channelId}/call/renegotiate`, {
          sdp: this.pc.localDescription!.sdp,
        })
      }
    })
  }

  private onTrack(ev: RTCTrackEvent): void {
    const mid = ev.transceiver.mid
    if (!mid) return
    const info = this.midInfo.get(mid)
    if (!info) return
    this.attachReceiver(ev.receiver, info.mdid, info.kind, mid)
    this.remote.set(mid, { mid, ...info, stream: new MediaStream([ev.track]) })
    this.emit()
  }

  private async beat(): Promise<void> {
    try {
      const res = await this.space.call<{ budgetExceeded: boolean }>(
        'POST',
        `/c/${this.channelId}/call/heartbeat`,
      )
      if (res.budgetExceeded) {
        this.error = 'budget_exceeded'
        await this.leave()
      }
    } catch {
      // A missed heartbeat is retried on the next interval.
    }
  }

  async leave(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.unsubscribeStore?.()
    this.unsubscribeEpoch?.()
    this.mic.stop()
    for (const s of this.sent.values()) s.track.stop()
    this.sent.clear()
    this.remote.clear()
    this.pc.close()
    this.worker.terminate()
    await this.space.call('POST', `/c/${this.channelId}/call/leave`).catch(() => undefined)
    this.emit()
  }

  get isClosed(): boolean {
    return this.closed
  }
}
