import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DeviceSnapshot } from '../types/protocol';
import { resolveAdbBin, type AdbExecutor } from './AdbBackupExecutor';

export interface AdbFramePayload {
  serial: string;
  timestamp: number;
  data: Buffer;
  width: number;
  height: number;
  mimeType: 'image/jpeg' | 'image/png';
}

export interface AdbMirrorOptions {
  fps?: number;
  width?: number;
  height?: number;
  quality?: number;
}

const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

let cachedFfmpegBin: string | null | undefined;

export function resolveFfmpegBin(): string | undefined {
  if (cachedFfmpegBin !== undefined) return cachedFfmpegBin ?? undefined;
  const found = resolveFfmpegBinUncached();
  cachedFfmpegBin = found ?? null;
  return found;
}

function resolveFfmpegBinUncached(): string | undefined {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) return process.env.FFMPEG_PATH;
  const prebuilt = path.resolve(__dirname, '../../../prebuilt/ffmpeg.exe');
  if (fs.existsSync(prebuilt)) return prebuilt;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const staticBin = require('ffmpeg-static') as string | null;
    if (staticBin && fs.existsSync(staticBin)) return staticBin;
  } catch {
    /* ignore */
  }
  if (fs.existsSync('C:\\ffmpeg\\bin\\ffmpeg.exe')) return 'C:\\ffmpeg\\bin\\ffmpeg.exe';
  try {
    const found = execFileSync('where.exe', ['ffmpeg'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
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
      if (!dir.startsWith('Gyan.FFmpeg')) continue;
      const pkgDir = path.join(winget, dir);
      for (const sub of fs.readdirSync(pkgDir)) {
        const exe = path.join(pkgDir, sub, 'bin', 'ffmpeg.exe');
        if (fs.existsSync(exe)) return exe;
      }
    }
  }
  return undefined;
}

interface MirrorProfile {
  fps: number;
  width: number;
  height: number;
  bitRate: number;
  qscale: number;
}

function resolveMirrorProfile(opts?: AdbMirrorOptions): MirrorProfile {
  const fps = Math.max(1, Math.min(30, Math.round(opts?.fps ?? 8)));
  const rawW = Math.max(160, Math.min(1280, Math.round(opts?.width ?? 480)));
  const rawH = Math.max(90, Math.min(720, Math.round(opts?.height ?? 270)));
  // H.264 인코더는 16의 배수 해상도에서 가장 안정적
  const width = Math.max(160, Math.round(rawW / 16) * 16);
  const height = Math.max(96, Math.round(rawH / 16) * 16);
  const bitRate = width >= 960 ? 2_000_000 : fps <= 6 ? 700_000 : 1_200_000;
  const quality = opts?.quality ?? 45;
  // ffmpeg mjpeg -q:v: 2(최고) ~ 31(최저). quality 35→10, 45→8, 55→6
  const qscale = Math.max(3, Math.min(14, Math.round(16 - quality * 0.18)));
  return { fps, width, height, bitRate, qscale };
}

interface MirrorSession {
  active: boolean;
  timer?: NodeJS.Timeout;
  ip: string;
  profile: MirrorProfile;
  procs: ChildProcess[];
}

/**
 * Unity SDK 미탑재 앱(YouTube, 타사 앱, Quest 홈 등)을 위한 무선 ADB 화면 미러링 폴백.
 * - PC에 ffmpeg가 있으면 Quest `screenrecord --output-format=h264` → ffmpeg MJPEG 파이프로 전송
 * - 미지원 시 기존 `screencap` 스냅샷 루프로 자동 폴백
 */
export class AdbMirrorManager {
  private readonly sessions = new Map<string, MirrorSession>();
  private readonly ffmpegBin = resolveFfmpegBin();

  constructor(
    private readonly adb: AdbExecutor,
    private readonly onFrame: (frame: AdbFramePayload) => void,
    private readonly log: (msg: string) => void = () => undefined,
  ) {}

  syncDevices(devices: DeviceSnapshot[], enabled: boolean, opts?: AdbMirrorOptions): void {
    for (const d of devices) {
      if (!enabled || d.sdkConnected || d.status !== 'ONLINE' || d.ip === '0.0.0.0') {
        this.stop(d.serial);
      } else {
        this.start(d.serial, d.ip, opts);
      }
    }
  }

  onDeviceUpdate(d: DeviceSnapshot): void {
    const s = this.sessions.get(d.serial);
    if (!s) return;
    if (d.sdkConnected || d.status !== 'ONLINE' || d.ip === '0.0.0.0') {
      this.stop(d.serial);
    } else {
      s.ip = d.ip;
    }
  }

  start(serial: string, ip: string, opts?: AdbMirrorOptions): void {
    if ((!this.adb.captureScreen && !this.ffmpegBin) || ip === '0.0.0.0') return;
    const profile = resolveMirrorProfile(opts);
    const existing = this.sessions.get(serial);
    if (existing?.active) {
      existing.ip = ip;
      const changed =
        existing.profile.fps !== profile.fps ||
        existing.profile.width !== profile.width ||
        existing.profile.height !== profile.height ||
        existing.profile.bitRate !== profile.bitRate;
      if (!changed) return;
      this.stop(serial);
    }
    const state: MirrorSession = { active: true, ip, profile, procs: [] };
    this.sessions.set(serial, state);
    this.log(
      `[adb-mirror] started for ${serial} (${ip}, mode=${
        this.ffmpegBin ? `h264-${profile.width}x${profile.height}@${profile.fps}fps` : 'screencap'
      })`,
    );
    void this.loop(serial, state);
  }

  stop(serial: string): void {
    const s = this.sessions.get(serial);
    if (!s) return;
    s.active = false;
    if (s.timer) clearTimeout(s.timer);
    for (const p of s.procs) {
      try {
        p.kill();
      } catch {
        /* ignore */
      }
    }
    s.procs.length = 0;
    this.sessions.delete(serial);
    this.adb.disconnectMirror?.(s.ip);
  }

  stopAll(): void {
    for (const serial of [...this.sessions.keys()]) this.stop(serial);
  }

  private async loop(serial: string, state: MirrorSession): Promise<void> {
    this.adb.holdMirror?.(state.ip);

    while (state.active) {
      if (this.ffmpegBin) {
        let firstRun = true;
        while (state.active) {
          const framesSent = await this.runH264Stream(serial, state, this.ffmpegBin, firstRun);
          firstRun = false;
          if (!state.active) return;
          if (framesSent === 0) {
            this.log(`[adb-mirror] h264 stream yielded 0 frames for ${serial}; falling back to screencap`);
            break;
          }
        }
      }

      if (!this.adb.captureScreen) {
        await new Promise<void>((resolve) => {
          state.timer = setTimeout(resolve, 3_000);
        });
        continue;
      }

      const deadline = this.ffmpegBin ? Date.now() + 30_000 : Infinity;
      let consecutiveFailures = 0;
      while (state.active && Date.now() < deadline) {
        try {
          const png = await this.adb.captureScreen({ serial, ip: state.ip });
          if (!state.active) return;
          consecutiveFailures = 0;
          if (png.length > 0) {
            this.onFrame({
              serial,
              timestamp: Date.now(),
              width: 0,
              height: 0,
              data: png,
              mimeType: 'image/png',
            });
          }
        } catch (e) {
          consecutiveFailures++;
          const msg = e instanceof Error ? e.message : String(e);
          if (consecutiveFailures >= 5) {
            this.log(`[adb-mirror] stopped for ${serial} after 5 failures: ${msg}`);
            this.stop(serial);
            return;
          }
          await new Promise<void>((resolve) => {
            state.timer = setTimeout(resolve, consecutiveFailures * 1_000);
          });
          continue;
        }
        if (!state.active) return;
        await new Promise<void>((resolve) => {
          state.timer = setTimeout(resolve, 50);
        });
      }
    }
  }

  private runH264Stream(serial: string, state: MirrorSession, ffmpegBin: string, firstRun: boolean): Promise<number> {
    const adbBin = resolveAdbBin() ?? 'adb';
    const target = `${state.ip}:5555`;

    const startPipeline = (resolve: (n: number) => void) => {
      if (!state.active) return resolve(0);
      let framesSent = 0;
      const { fps, width, height, bitRate, qscale } = state.profile;
      const adbProc = spawn(
        adbBin,
        [
          '-s',
          target,
          'exec-out',
          'screenrecord',
          '--output-format=h264',
          '--bit-rate',
          String(bitRate),
          '--size',
          `${width}x${height}`,
          '--time-limit',
          '180',
          '-',
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      // raw h264 파이프 입력에 -fflags nobuffer 를 쓰면 출력이 0바이트가 되므로 금지
      const ffProc = spawn(
        ffmpegBin,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-flags',
          'low_delay',
          '-probesize',
          '65536',
          '-analyzeduration',
          '0',
          '-f',
          'h264',
          '-i',
          'pipe:0',
          '-an',
          '-vf',
          `fps=${fps}`,
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          '-q:v',
          String(qscale),
          '-flush_packets',
          '1',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );
      state.procs.push(adbProc, ffProc);
      adbProc.stdout.on('error', () => {});
      ffProc.stdin.on('error', () => {});
      ffProc.stdout.on('error', () => {});
      adbProc.stdout.pipe(ffProc.stdin);

      let buf: Buffer = Buffer.alloc(0);
      ffProc.stdout.on('data', (chunk: Buffer) => {
        if (!state.active) return;
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        while (true) {
          const soi = buf.indexOf(JPEG_SOI);
          if (soi === -1) {
            buf = Buffer.alloc(0);
            break;
          }
          const eoi = buf.indexOf(JPEG_EOI, soi + 2);
          if (eoi === -1) {
            if (soi > 0) buf = buf.subarray(soi);
            break;
          }
          const jpeg = Buffer.from(buf.subarray(soi, eoi + 2));
          buf = buf.subarray(eoi + 2);
          framesSent++;
          this.onFrame({
            serial,
            timestamp: Date.now(),
            width,
            height,
            data: jpeg,
            mimeType: 'image/jpeg',
          });
        }
      });

      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try {
          adbProc.kill();
        } catch {
          /* ignore */
        }
        try {
          ffProc.kill();
        } catch {
          /* ignore */
        }
        resolve(framesSent);
      };
      ffProc.on('close', finish);
      adbProc.on('close', () => {
        try {
          ffProc.stdin.end();
        } catch {
          /* ignore */
        }
      });
      ffProc.on('error', finish);
      adbProc.on('error', finish);
    };

    return new Promise<number>((resolve) => {
      if (!firstRun) {
        startPipeline(resolve);
        return;
      }
      const connect = spawn(adbBin, ['connect', target], { stdio: 'ignore' });
      state.procs.push(connect);
      connect.on('close', () => startPipeline(resolve));
      connect.on('error', () => resolve(0));
    });
  }
}
