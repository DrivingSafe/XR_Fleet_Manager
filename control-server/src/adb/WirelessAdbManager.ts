import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveAdbBin } from './AdbBackupExecutor';
import { resolveFfmpegBin } from './AdbMirrorManager';

const execFileAsync = promisify(execFile);

let cachedScrcpyBin: string | null | undefined;

export function resolveScrcpyBin(): string | undefined {
  if (cachedScrcpyBin !== undefined) return cachedScrcpyBin ?? undefined;
  const found = resolveScrcpyBinUncached();
  cachedScrcpyBin = found ?? null;
  return found;
}

function resolveScrcpyBinUncached(): string | undefined {
  if (process.env.SCRCPY_PATH && fs.existsSync(process.env.SCRCPY_PATH)) return process.env.SCRCPY_PATH;
  const bundled = path.resolve(__dirname, '../../../prebuilt/tools/scrcpy/scrcpy.exe');
  if (fs.existsSync(bundled)) return bundled;
  try {
    const found = execFileSync('where.exe', ['scrcpy'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)[0]
      ?.trim();
    if (found && fs.existsSync(found)) return found;
  } catch {
    /* ignore */
  }
  const winget = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages')
    : '';
  if (winget && fs.existsSync(winget)) {
    for (const dir of fs.readdirSync(winget)) {
      if (!dir.startsWith('Genymobile.scrcpy')) continue;
      const pkgDir = path.join(winget, dir);
      for (const sub of fs.readdirSync(pkgDir)) {
        const exe = path.join(pkgDir, sub, 'scrcpy.exe');
        if (fs.existsSync(exe)) return exe;
      }
    }
  }
  return undefined;
}

export interface AdbUsbDevice {
  serial: string;
  state: string;
  model: string;
}

export interface AdbWirelessDevice {
  target: string;
  ip: string;
  state: string;
  model: string;
  previewRunning: boolean;
}

export interface WirelessAdbStatus {
  tools: { adb: boolean; scrcpy: boolean; ffmpeg: boolean };
  usbDevices: AdbUsbDevice[];
  wirelessDevices: AdbWirelessDevice[];
}

export interface ConnectResult {
  ok: boolean;
  serial?: string;
  ip?: string;
  target?: string;
  message: string;
}

/**
 * USB 탐지 → tcpip 5555 전환 → wlan0 IP 획득 → adb connect 무선 유지 → scrcpy 다중 미리보기 관리.
 */
export class WirelessAdbManager {
  private readonly previews = new Map<string, { proc: ChildProcess; title: string; startedAt: number }>();
  private autoTimer: NodeJS.Timeout | null = null;
  private autoBusy = false;
  private readonly autoDone = new Set<string>();
  private readonly autoRetryAfter = new Map<string, number>();
  private cachedStatus: WirelessAdbStatus | null = null;
  private cachedStatusAt = 0;
  private statusInFlight: Promise<WirelessAdbStatus> | null = null;
  private readonly pausedSerials = new Map<string, number>();
  private globalPauseCount = 0;
  private readonly ipConnectAttemptAt = new Map<string, number>();
  private shouldAutoEnable: (serial: string) => boolean = () => true;
  private lastReconnectOfflineAt = 0;

  constructor(private readonly log: (msg: string) => void = () => undefined) {}

  pauseUsb(serial?: string): () => void {
    let released = false;
    if (serial) {
      this.pausedSerials.set(serial, (this.pausedSerials.get(serial) ?? 0) + 1);
    } else {
      this.globalPauseCount += 1;
    }
    return () => {
      if (released) return;
      released = true;
      if (serial) {
        const cur = this.pausedSerials.get(serial) ?? 0;
        if (cur <= 1) this.pausedSerials.delete(serial);
        else this.pausedSerials.set(serial, cur - 1);
      } else {
        this.globalPauseCount = Math.max(0, this.globalPauseCount - 1);
      }
    };
  }

  markAutoDone(serial: string): void {
    this.autoDone.add(serial);
    this.autoRetryAfter.delete(serial);
  }

  /**
   * 이미 tcpip 5555가 열려 있는 기기 IP에 대해 조용히 무선 ADB 연결을 재수립한다 (30초 쿨다운).
   */
  async tryConnectIp(ip: string): Promise<boolean> {
    if (!ip || ip === '0.0.0.0' || ip.startsWith('127.') || this.globalPauseCount > 0) return false;
    if (this.cachedStatus?.wirelessDevices.some((w) => w.ip === ip && w.state === 'device')) {
      return true;
    }
    const now = Date.now();
    const prevAttempt = this.ipConnectAttemptAt.get(ip) ?? 0;
    if (now - prevAttempt < 30_000) return false;
    this.ipConnectAttemptAt.set(ip, now);
    try {
      const out = await this.runAdb(['connect', `${ip}:5555`], 4_000);
      if (/connected to/i.test(out)) {
        this.cachedStatus = null;
        return true;
      }
    } catch {
      /* ignore unreachable wireless ADB */
    }
    return false;
  }

  startAutoWireless(intervalMs = 8_000, shouldAutoEnable?: (serial: string) => boolean): void {
    if (shouldAutoEnable) this.shouldAutoEnable = shouldAutoEnable;
    if (this.autoTimer) return;
    this.autoTimer = setInterval(() => void this.autoTick(), intervalMs);
    this.autoTimer.unref();
  }

  stopAutoWireless(): void {
    if (this.autoTimer) clearInterval(this.autoTimer);
    this.autoTimer = null;
  }

  private async autoTick(): Promise<void> {
    if (this.autoBusy || this.globalPauseCount > 0) return;
    this.autoBusy = true;
    try {
      const st = await this.getStatus();
      const present = new Set(st.usbDevices.map((d) => d.serial));
      for (const s of [...this.autoDone]) {
        if (!present.has(s)) this.autoDone.delete(s);
      }
      const now = Date.now();
      for (const d of st.usbDevices) {
        if (this.globalPauseCount > 0) break;
        if ((this.pausedSerials.get(d.serial) ?? 0) > 0) continue;
        if (d.state !== 'device' || this.autoDone.has(d.serial)) continue;
        // 아직 대시보드에 미등록·미접속인 기기에 tcpip 5555를 먼저 걸어 USB adbd가 재시작되는 것을 방지
        if (!this.shouldAutoEnable(d.serial)) continue;
        const retryAt = this.autoRetryAfter.get(d.serial) ?? 0;
        if (now < retryAt) continue;
        const res = await this.connectUsbWireless(d.serial);
        if (res.ok) {
          this.autoDone.add(d.serial);
          this.autoRetryAfter.delete(d.serial);
          this.log(`[auto-wireless] ${res.message}`);
        } else {
          this.autoRetryAfter.set(d.serial, now + 60_000);
          this.log(`[auto-wireless] ${d.serial} failed (retry in 60s): ${res.message}`);
        }
      }
    } finally {
      this.autoBusy = false;
    }
  }

  private adbBin(): string | undefined {
    return resolveAdbBin();
  }

  private async runAdb(args: string[], timeout = 15_000): Promise<string> {
    const adb = this.adbBin() ?? 'adb';
    const { stdout, stderr } = await execFileAsync(adb, args, { timeout });
    return `${stdout}\n${stderr}`.trim();
  }

  async getStatus(force = false): Promise<WirelessAdbStatus> {
    const now = Date.now();
    if (!force && this.cachedStatus && now - this.cachedStatusAt < 3_000) {
      return this.cachedStatus;
    }
    if (!force && this.statusInFlight) {
      return this.statusInFlight;
    }
    const p = this.fetchStatusUncached().finally(() => {
      if (this.statusInFlight === p) this.statusInFlight = null;
    });
    this.statusInFlight = p;
    return p;
  }

  private async fetchStatusUncached(): Promise<WirelessAdbStatus> {
    const adb = this.adbBin();
    const scrcpy = resolveScrcpyBin();
    const ffmpeg = resolveFfmpegBin();
    const tools = { adb: Boolean(adb), scrcpy: Boolean(scrcpy), ffmpeg: Boolean(ffmpeg) };

    const usbDevices: AdbUsbDevice[] = [];
    const wirelessDevices: AdbWirelessDevice[] = [];

    const fillFromOutput = (out: string) => {
      usbDevices.length = 0;
      wirelessDevices.length = 0;
      const lines = out.split(/\r?\n/);
      const headerIdx = lines.findIndex((l) => /^List of devices attached/i.test(l.trim()));
      const deviceLines = headerIdx >= 0 ? lines.slice(headerIdx + 1) : lines;
      for (const raw of deviceLines) {
        const line = raw.trim();
        if (!line || line.startsWith('*') || /^List of devices attached/i.test(line)) continue;
        const parts = line.split(/\s+/);
        const id = parts[0];
        const state = parts[1] ?? 'unknown';
        if (!id || !state || state === 'unknown') continue;
        const modelMatch = line.match(/model:(\S+)/);
        const model = modelMatch ? modelMatch[1].replace(/_/g, ' ') : 'Quest';

        if (id.includes(':')) {
          wirelessDevices.push({
            target: id,
            ip: id.split(':')[0],
            state,
            model,
            previewRunning: this.previews.has(id),
          });
        } else {
          usbDevices.push({ serial: id, state, model });
        }
      }
    };

    try {
      const out = await this.runAdb(['devices', '-l'], 8_000);
      fillFromOutput(out);
      const hasOfflineUsb = usbDevices.some((u) => u.state === 'offline');
      const now = Date.now();
      if (hasOfflineUsb && now - this.lastReconnectOfflineAt > 10_000) {
        this.lastReconnectOfflineAt = now;
        await this.runAdb(['reconnect', 'offline'], 4_000).catch(() => '');
        await new Promise((r) => setTimeout(r, 500));
        const retryOut = await this.runAdb(['devices', '-l'], 8_000).catch(() => '');
        if (retryOut) fillFromOutput(retryOut);
      }
    } catch {
      /* adb 미설치 또는 미실행 시 빈 목록 */
    }

    const res = { tools, usbDevices, wirelessDevices };
    this.cachedStatus = res;
    this.cachedStatusAt = Date.now();
    return res;
  }

  /** USB 기기가 인식되지 않을 때 PC ADB 서버를 재시작하고 즉시 재스캔한다. */
  async restartServer(): Promise<WirelessAdbStatus> {
    this.log('[adb] restarting local ADB server...');
    await this.runAdb(['kill-server'], 6_000).catch(() => '');
    await new Promise((r) => setTimeout(r, 400));
    await this.runAdb(['start-server'], 10_000).catch(() => '');
    this.cachedStatus = null;
    this.autoDone.clear();
    this.autoRetryAfter.clear();
    this.ipConnectAttemptAt.clear();
    return this.getStatus(true);
  }

  async connectUsbWireless(requestedSerial?: string): Promise<ConnectResult> {
    const status = await this.getStatus(true);
    if (status.usbDevices.length === 0) {
      return { ok: false, message: 'USB로 연결된 Quest가 없습니다. 케이블을 연결해 주세요.' };
    }

    const chosen = requestedSerial
      ? status.usbDevices.find((d) => d.serial === requestedSerial)
      : status.usbDevices.find((d) => d.state === 'device') ?? status.usbDevices[0];

    if (!chosen) {
      return { ok: false, message: `선택한 기기(${requestedSerial})를 USB에서 찾을 수 없습니다.` };
    }
    if (chosen.state === 'unauthorized') {
      return { ok: false, serial: chosen.serial, message: '헤드셋 안에서 "USB 디버깅 허용"을 눌러주세요.' };
    }
    if (chosen.state !== 'device') {
      return { ok: false, serial: chosen.serial, message: `기기 상태가 준비되지 않았습니다 (${chosen.state}).` };
    }

    const serial = chosen.serial;
    try {
      const curPort = await this.runAdb(['-s', serial, 'shell', 'getprop', 'service.adb.tcp.port'], 8_000).catch(() => '');
      if (curPort.trim() !== '5555') {
        this.log(`[wireless-adb] ${serial}: switching to tcpip 5555`);
        await this.runAdb(['-s', serial, 'tcpip', '5555'], 10_000);
        await this.runAdb(['-s', serial, 'wait-for-device'], 15_000).catch(() => undefined);
      }

      const ip = await this.findWlanIp(serial);
      if (!ip) {
        return { ok: false, serial, message: 'Quest의 Wi-Fi(wlan0) IP를 찾을 수 없습니다. Wi-Fi 연결을 확인하세요.' };
      }

      const target = `${ip}:5555`;
      this.log(`[wireless-adb] ${serial}: connecting ${target}`);
      const connOut = await this.runAdb(['connect', target], 10_000);
      if (!/connected to/i.test(connOut)) {
        return { ok: false, serial, ip, target, message: `무선 연결 실패: ${connOut}` };
      }

      if (process.env.AUTO_DISABLE_GUARDIAN !== '0') {
        await this.runAdb(['-s', target, 'shell', 'setprop', 'debug.oculus.guardian_pause', '1'], 5_000).catch(
          () => '',
        );
      }

      this.cachedStatus = null;
      return {
        ok: true,
        serial,
        ip,
        target,
        message: `무선 ADB 연결 완료 (${target})! 이제 USB 케이블을 뽑아도 연결이 유지됩니다.`,
      };
    } catch (e) {
      return {
        ok: false,
        serial,
        message: `무선 연결 중 오류: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  private async findWlanIp(serial: string): Promise<string | undefined> {
    for (let i = 0; i < 3; i++) {
      const ipOut = await this.runAdb(['-s', serial, 'shell', 'ip', '-f', 'inet', 'addr', 'show', 'wlan0'], 8_000).catch(() => '');
      let ip = ipOut.match(/inet\s+(\d+\.\d+\.\d+\.\d+)/)?.[1];
      if (!ip) {
        const routeOut = await this.runAdb(['-s', serial, 'shell', 'ip', 'route'], 8_000).catch(() => '');
        ip = routeOut.match(/src\s+(\d+\.\d+\.\d+\.\d+)/)?.[1];
      }
      if (ip) return ip;
      await new Promise((r) => setTimeout(r, 1_000));
    }
    return undefined;
  }

  async disconnectWireless(target: string): Promise<{ ok: boolean; message: string }> {
    this.stopPreview(target);
    try {
      const out = await this.runAdb(['disconnect', target], 8_000);
      this.cachedStatus = null;
      return { ok: true, message: out || `disconnected ${target}` };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  startPreview(target: string, title?: string): { ok: boolean; message: string } {
    const scrcpy = resolveScrcpyBin();
    if (!scrcpy) {
      return { ok: false, message: 'scrcpy가 설치되어 있지 않습니다. start-mdm.bat를 다시 실행해 자동 구성하세요.' };
    }
    if (this.previews.has(target)) {
      return { ok: true, message: `이미 미리보기가 실행 중입니다 (${target}).` };
    }

    const adb = this.adbBin();
    const winTitle = title?.trim() || `Quest (${target})`;
    const args = ['-s', target, '--no-audio', '--max-fps=15', '--max-size=1280', '--window-title', winTitle];
    this.log(`[scrcpy] start: ${scrcpy} ${args.join(' ')}`);

    const proc = spawn(scrcpy, args, {
      stdio: 'ignore',
      env: { ...process.env, ...(adb ? { ADB: adb } : {}) },
    });
    this.previews.set(target, { proc, title: winTitle, startedAt: Date.now() });

    const cleanup = () => {
      const cur = this.previews.get(target);
      if (cur?.proc === proc) this.previews.delete(target);
    };
    proc.on('close', cleanup);
    proc.on('error', (err) => {
      this.log(`[scrcpy] error (${target}): ${err.message}`);
      cleanup();
    });

    return { ok: true, message: `scrcpy 미리보기 시작 (${winTitle})` };
  }

  stopPreview(target: string): { ok: boolean; message: string } {
    const session = this.previews.get(target);
    if (!session) return { ok: false, message: '실행 중인 미리보기가 없습니다.' };
    try {
      session.proc.kill();
    } catch {
      /* ignore */
    }
    this.previews.delete(target);
    return { ok: true, message: `미리보기 중지됨 (${target})` };
  }

  stopAllPreviews(): void {
    for (const target of [...this.previews.keys()]) {
      this.stopPreview(target);
    }
  }
}
