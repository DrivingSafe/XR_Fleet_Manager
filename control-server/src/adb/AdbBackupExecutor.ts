import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Adb } from '@devicefarmer/adbkit';

let cachedAdbBin: string | null | undefined;

export function resolveAdbBin(): string | undefined {
  if (cachedAdbBin !== undefined) return cachedAdbBin ?? undefined;
  const found = resolveAdbBinUncached();
  cachedAdbBin = found ?? null;
  return found;
}

function resolveAdbBinUncached(): string | undefined {
  if (process.env.ADB_PATH && fs.existsSync(process.env.ADB_PATH)) return process.env.ADB_PATH;
  // 이미 떠 있는 adb 서버와 같은 바이너리를 써서 버전 불일치 재시작을 방지
  try {
    const found = execFileSync('where.exe', ['adb'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)[0]
      ?.trim();
    if (found && fs.existsSync(found)) return found;
  } catch {
    /* ignore */
  }
  const root = path.resolve(__dirname, '../../..');
  const bundled = [
    path.join(root, 'prebuilt', 'tools', 'platform-tools', 'adb.exe'),
    path.join(root, 'prebuilt', 'tools', 'scrcpy', 'adb.exe'),
  ];
  for (const p of bundled) {
    if (fs.existsSync(p)) return p;
  }
  const local = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe')
    : '';
  if (local && fs.existsSync(local)) return local;
  const unityHub = 'C:\\Program Files\\Unity\\Hub\\Editor';
  if (fs.existsSync(unityHub)) {
    for (const ver of fs.readdirSync(unityHub)) {
      const p = path.join(unityHub, ver, 'Editor', 'Data', 'PlaybackEngines', 'AndroidPlayer', 'SDK', 'platform-tools', 'adb.exe');
      if (fs.existsSync(p)) return p;
    }
  }
  return undefined; // 기본값('adb') 사용
}

/** CommandRouter 가 의존하는 ADB 실행 인터페이스 (테스트에서 대체 가능) */
export interface AdbExecutor {
  /** 기기에서 shell 명령 1건 실행 후 stdout 반환. 실패 시 reject */
  run(target: { serial: string; ip: string }, shellCommand: string, opts?: AdbRunOptions): Promise<string>;
  /** 기기 화면 PNG 스냅샷 캡처 (무선 ADB 미러링 폴백용) */
  captureScreen?(target: { serial: string; ip: string }): Promise<Buffer>;
  /** 미러링 종료 시 ADB TCP 세션 정리 */
  disconnectMirror?(ip: string): void;
  /** 미러링 시작 시 해당 IP 세션을 유지 목록에 등록 */
  holdMirror?(ip: string): void;
}

export interface AdbRunOptions {
  /**
   * 명령 실행 결과로 기기가 연결을 끊는 경우 (reboot).
   * 연결·명령 전송까지 성공했다면 이후 응답 없음/연결 끊김은 성공으로 처리한다.
   * 연결 자체가 실패하면 그대로 reject.
   */
  expectDisconnect?: boolean;
}

/** expectDisconnect 명령에서 응답을 기다려 주는 시간 */
const DISCONNECT_SETTLE_MS = 3_000;

export interface AdbBackupOptions {
  /** 로컬 adb 서버 (adb start-server). 기본 127.0.0.1:5037 */
  adbServerHost?: string;
  adbServerPort?: number;
  /** Quest 의 ADB TCP 포트 (adb tcpip 5555) */
  devicePort?: number;
  /** connect→명령→disconnect 전체 제한 시간 */
  timeoutMs?: number;
  /** 동시에 수행할 ADB 세션 수 (20~50대 일괄 폴백 시 adb 서버 보호) */
  maxConcurrent?: number;
}

/**
 * On-Demand 무선 ADB. 상시 연결을 유지하지 않고
 * `adb connect <ip>:5555 → shell → adb disconnect` 를 명령마다 수행한다.
 * 같은 기기에 대한 요청은 직렬화한다.
 */
export class AdbBackupExecutor implements AdbExecutor {
  private readonly client;
  private readonly devicePort: number;
  private readonly timeoutMs: number;
  private readonly maxConcurrent: number;
  private readonly maxScreencapConcurrent = 3;

  private active = 0;
  private activeScreencap = 0;
  private readonly highWaiters: Array<() => void> = [];
  private readonly lowWaiters: Array<() => void> = [];
  private readonly screencapWaiters: Array<() => void> = [];
  private readonly perDeviceTail = new Map<string, Promise<unknown>>();
  private readonly mirrorConnected = new Set<string>();
  private readonly connectedIps = new Set<string>();

  constructor(opts: AdbBackupOptions = {}) {
    const bin = resolveAdbBin();
    this.client = Adb.createClient({
      host: opts.adbServerHost ?? '127.0.0.1',
      port: opts.adbServerPort ?? 5037,
      ...(bin ? { bin } : {}),
    });
    this.devicePort = opts.devicePort ?? 5555;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.maxConcurrent = opts.maxConcurrent ?? 6;
  }

  run(target: { serial: string; ip: string }, shellCommand: string, opts: AdbRunOptions = {}): Promise<string> {
    return this.enqueue(
      target.ip,
      () => this.execute(target.ip, shellCommand, opts.expectDisconnect === true),
      'high',
    );
  }

  captureScreen(target: { serial: string; ip: string }): Promise<Buffer> {
    return this.enqueue(
      target.ip,
      () => this.limitedScreencap(() => this.executeScreencap(target.ip)),
      'low',
    );
  }

  holdMirror(ip: string): void {
    this.mirrorConnected.add(ip);
  }

  disconnectMirror(ip: string): void {
    this.mirrorConnected.delete(ip);
  }

  resetConnections(): void {
    this.connectedIps.clear();
    this.mirrorConnected.clear();
  }

  private enqueue<T>(ip: string, fn: () => Promise<T>, priority: 'high' | 'low'): Promise<T> {
    const prev = this.perDeviceTail.get(ip) ?? Promise.resolve();
    const job = prev.catch(() => undefined).then(() => this.limited(fn, priority));
    const tail = job.catch(() => undefined);
    this.perDeviceTail.set(ip, tail);
    void tail.then(() => {
      if (this.perDeviceTail.get(ip) === tail) this.perDeviceTail.delete(ip);
    });
    return job;
  }

  private async limited<T>(fn: () => Promise<T>, priority: 'high' | 'low'): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => {
        if (priority === 'high') this.highWaiters.push(resolve);
        else this.lowWaiters.push(resolve);
      });
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.highWaiters.shift() ?? this.lowWaiters.shift();
      next?.();
    }
  }

  private async limitedScreencap<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeScreencap >= this.maxScreencapConcurrent) {
      await new Promise<void>((resolve) => this.screencapWaiters.push(resolve));
    }
    this.activeScreencap++;
    try {
      return await fn();
    } finally {
      this.activeScreencap--;
      this.screencapWaiters.shift()?.();
    }
  }

  private async execute(ip: string, shellCommand: string, expectDisconnect: boolean): Promise<string> {
    const deviceId = `${ip}:${this.devicePort}`;
    let timer: NodeJS.Timeout | undefined;
    let settleTimer: NodeJS.Timeout | undefined;
    // 연결 + 명령 전송까지 끝났는지 (expectDisconnect 판정 기준)
    let commandSent = false;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`ADB timeout after ${this.timeoutMs}ms (${deviceId})`)),
        this.timeoutMs,
      );
    });

    let failed = false;
    let activeStream: { destroy?: () => void } | undefined;
    const work = (async () => {
      if (!this.connectedIps.has(ip)) {
        await this.client.connect(ip, this.devicePort);
        this.connectedIps.add(ip);
      }
      let stream: Awaited<ReturnType<ReturnType<typeof this.client.getDevice>['shell']>>;
      try {
        stream = await this.client.getDevice(deviceId).shell(shellCommand);
      } catch {
        // 기기 재연결 또는 offline 세션인 경우 disconnect 후 깨끗하게 재연결
        this.connectedIps.delete(ip);
        await this.client.disconnect(ip, this.devicePort).catch(() => undefined);
        await this.client.connect(ip, this.devicePort);
        this.connectedIps.add(ip);
        stream = await this.client.getDevice(deviceId).shell(shellCommand);
      }
      activeStream = stream as unknown as { destroy?: () => void };
      stream.on?.('error', () => undefined);
      commandSent = true;
      if (expectDisconnect) {
        // reboot 등: 응답이 오거나, 끊기거나, 잠시 후 무응답이면 명령은 전달된 것으로 본다
        const settled = new Promise<string>((resolve) => {
          settleTimer = setTimeout(() => resolve(''), DISCONNECT_SETTLE_MS);
        });
        const read = Adb.util
          .readAll(stream)
          .then((b: Buffer) => b.toString('utf8').trim())
          .catch(() => '');
        return await Promise.race([read, settled]);
      }
      const out = await Adb.util.readAll(stream);
      return out.toString('utf8').trim();
    })();

    try {
      return await Promise.race([work, timeout]);
    } catch (e) {
      if (expectDisconnect && commandSent) return '(device disconnected after command)';
      failed = true;
      throw e;
    } finally {
      clearTimeout(settleTimer);
      clearTimeout(timer);
      if (failed) {
        try {
          activeStream?.destroy?.();
        } catch {
          /* ignore */
        }
      }
      // 무선 ADB 세션을 매번 끊으면 재연결 폭풍 및 scrcpy 강제 종료가 발생하므로,
      // 재부팅/전원종료 또는 오류 발생 시에만 세션을 정리한다.
      work.catch(() => undefined);
      if ((expectDisconnect || failed) && !this.mirrorConnected.has(ip)) {
        this.connectedIps.delete(ip);
        Promise.resolve(this.client.disconnect(ip, this.devicePort)).catch(() => undefined);
      }
    }
  }

  private async executeScreencap(ip: string): Promise<Buffer> {
    const deviceId = `${ip}:${this.devicePort}`;
    let timer: NodeJS.Timeout | undefined;
    let activeStream: { destroy?: () => void } | undefined;
    let failed = false;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`ADB screencap timeout after ${this.timeoutMs}ms (${deviceId})`)),
        this.timeoutMs,
      );
    });
    const work = (async () => {
      if (!this.mirrorConnected.has(ip) || !this.connectedIps.has(ip)) {
        await this.client.connect(ip, this.devicePort);
        this.mirrorConnected.add(ip);
        this.connectedIps.add(ip);
      }
      let stream: Awaited<ReturnType<ReturnType<typeof this.client.getDevice>['screencap']>>;
      try {
        stream = await this.client.getDevice(deviceId).screencap();
      } catch {
        this.mirrorConnected.delete(ip);
        this.connectedIps.delete(ip);
        await this.client.disconnect(ip, this.devicePort).catch(() => undefined);
        await this.client.connect(ip, this.devicePort);
        this.mirrorConnected.add(ip);
        this.connectedIps.add(ip);
        stream = await this.client.getDevice(deviceId).screencap();
      }
      activeStream = stream as unknown as { destroy?: () => void };
      stream.on?.('error', () => undefined);
      return await Adb.util.readAll(stream);
    })();
    try {
      return await Promise.race([work, timeout]);
    } catch (e) {
      failed = true;
      this.mirrorConnected.delete(ip);
      this.connectedIps.delete(ip);
      Promise.resolve(this.client.disconnect(ip, this.devicePort)).catch(() => undefined);
      throw e;
    } finally {
      clearTimeout(timer);
      if (failed) {
        try {
          activeStream?.destroy?.();
        } catch {
          /* ignore */
        }
      }
      work.catch(() => undefined);
    }
  }
}
