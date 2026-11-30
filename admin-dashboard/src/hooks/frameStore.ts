export interface DeviceFrame {
  /** 렌더링 가능한 이미지 URL (blob: 또는 data: URL) */
  src: string;
  isObjectUrl?: boolean;
  /** 전송 전에 이미 좌안 단안으로 크롭된 프레임인지 여부 */
  singleEye?: boolean;
  mimeType?: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  timestamp: number;
  receivedAt: number;
}

type Listener = () => void;

function revokeLater(url: string, delayMs = 2_000): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
  if (delayMs <= 0) {
    URL.revokeObjectURL(url);
    return;
  }
  window.setTimeout(() => URL.revokeObjectURL(url), delayMs);
}

/**
 * 프레임 수신 폭주 시 전체 대시보드 재렌더를 막기 위한 외부 스토어.
 * rAF(또는 16ms) 단위로 같은 기기의 프레임을 마지막 1건만 병합해 해당 기기 구독자에게만 알린다.
 */
export class FrameStore {
  private readonly frames = new Map<string, DeviceFrame>();
  private readonly pending = new Map<string, DeviceFrame>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private scheduled = false;

  set(
    serial: string,
    frame: { data: string; mimeType?: 'image/jpeg' | 'image/png'; width: number; height: number; timestamp: number },
  ): void {
    if (typeof document !== 'undefined' && document.hidden) return;
    const mime = frame.mimeType ?? 'image/jpeg';
    this.enqueue(serial, {
      src: `data:${mime};base64,${frame.data}`,
      isObjectUrl: false,
      mimeType: mime,
      width: frame.width,
      height: frame.height,
      timestamp: frame.timestamp,
      receivedAt: Date.now(),
    });
  }

  setBinary(
    serial: string,
    bytes: Uint8Array,
    mimeType: 'image/jpeg' | 'image/png',
    width: number,
    height: number,
    timestamp: number,
    singleEye = false,
  ): void {
    if (typeof document !== 'undefined' && document.hidden) return;
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimeType }));
    this.enqueue(serial, {
      src: url,
      isObjectUrl: true,
      singleEye,
      mimeType,
      width,
      height,
      timestamp,
      receivedAt: Date.now(),
    });
  }

  private enqueue(serial: string, next: DeviceFrame): void {
    const superseded = this.pending.get(serial);
    if (superseded?.isObjectUrl) revokeLater(superseded.src, 0);
    this.pending.set(serial, next);
    if (this.scheduled) return;
    this.scheduled = true;
    const flush = () => {
      this.scheduled = false;
      if (this.pending.size === 0) return;
      const batch = [...this.pending.entries()];
      this.pending.clear();
      for (const [s, f] of batch) {
        const prev = this.frames.get(s);
        this.frames.set(s, f);
        if (prev?.isObjectUrl) revokeLater(prev.src, 2_000);
        this.emit(s);
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(flush);
    } else {
      setTimeout(flush, 16);
    }
  }

  get(serial: string): DeviceFrame | undefined {
    return this.frames.get(serial);
  }

  clear(serial?: string): void {
    if (serial) {
      const pend = this.pending.get(serial);
      if (pend?.isObjectUrl) revokeLater(pend.src, 0);
      this.pending.delete(serial);
      const prev = this.frames.get(serial);
      if (this.frames.delete(serial)) {
        if (prev?.isObjectUrl) revokeLater(prev.src, 200);
        this.emit(serial);
      }
      return;
    }
    const keys = new Set([...this.frames.keys(), ...this.pending.keys()]);
    for (const f of this.pending.values()) {
      if (f.isObjectUrl) revokeLater(f.src, 0);
    }
    for (const f of this.frames.values()) {
      if (f.isObjectUrl) revokeLater(f.src, 200);
    }
    this.pending.clear();
    this.frames.clear();
    for (const k of keys) this.emit(k);
  }

  isFresh(serial: string, now: number, windowMs = 10_000): boolean {
    const f = this.frames.get(serial);
    return Boolean(f && now - f.receivedAt <= windowMs);
  }

  countFresh(serials: string[], now: number, windowMs = 10_000): number {
    let n = 0;
    for (const s of serials) {
      if (this.isFresh(s, now, windowMs)) n++;
    }
    return n;
  }

  subscribeDevice(serial: string, listener: Listener): () => void {
    let set = this.listeners.get(serial);
    if (!set) {
      set = new Set();
      this.listeners.set(serial, set);
    }
    set.add(listener);
    return () => {
      const cur = this.listeners.get(serial);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) this.listeners.delete(serial);
    };
  }

  private emit(serial: string): void {
    const set = this.listeners.get(serial);
    if (!set) return;
    for (const l of set) l();
  }
}
