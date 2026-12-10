import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DeviceSnapshot, MirrorStage, MirrorStatusInfo } from '../types/protocol';
import { resolveAdbBin, type AdbExecutor } from './AdbBackupExecutor';

export interface AdbFramePayload {
  serial: string;
  timestamp: number;
  data: Buffer;
  width: number;
  height: number;
  mimeType: 'image/jpeg' | 'image/png';
  singleEye?: boolean;
}

export interface AdbMirrorOptions {
  fps?: number;
  width?: number;
  height?: number;
  quality?: number;
  stereo?: boolean;
}

const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const SCREENCAP_FALLBACK_INTERVAL_MS = 1_500;
const MAX_STREAM_BUF_BYTES = 2 * 1024 * 1024;
const INITIAL_FRAME_TIMEOUT_MS = 6_000;
const STREAM_STALL_TIMEOUT_MS = 15_000;
const TRANSCODE_TIMEOUT_MS = 5_000;
const ADB_CONNECT_TIMEOUT_MS = 6_000;
const AGENT_FRAME_SUPPRESS_MS = 12_000;

function transcodePngToJpeg(
  png: Buffer,
  ffmpegBin: string,
  width: number,
  qscale: number,
  cropLeftEye: boolean,
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const vf = cropLeftEye ? `crop=iw/2:ih:0:0,scale=${width}:-2` : `scale=${width}:-2`;
    const ff = spawn(
      ffmpegBin,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-threads',
        '1',
        '-filter_threads',
        '1',
        '-f',
        'image2pipe',
        '-vcodec',
        'png',
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-vf',
        vf,
        '-vcodec',
        'mjpeg',
        '-q:v',
        String(qscale),
        '-f',
        'image2pipe',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const done = (val: Buffer | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try {
        ff.kill();
      } catch {
        /* ignore */
      }
      done(null);
    }, TRANSCODE_TIMEOUT_MS);
    ff.stdout.on('data', (c: Buffer) => chunks.push(c));
    ff.stdout.on('error', () => {});
    ff.stdin.on('error', () => {});
    ff.on('error', () => done(null));
    ff.on('close', (code) => {
      if (code === 0 && chunks.length > 0) done(Buffer.concat(chunks));
      else done(null);
    });
    ff.stdin.end(png);
  });
}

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
  singleEye: boolean;
}

function resolveMirrorProfile(opts?: AdbMirrorOptions, deviceType = 'QUEST', fleetSize = 1): MirrorProfile {
  const fps = Math.max(1, Math.min(30, Math.round(opts?.fps ?? 8)));
  const rawW = Math.max(160, Math.min(1280, Math.round(opts?.width ?? 480)));
  const rawH = Math.max(90, Math.min(720, Math.round(opts?.height ?? 270)));
  // H.264 인코더는 16의 배수 해상도에서 가장 안정적
  const width = Math.max(160, Math.round(rawW / 16) * 16);
  const height = Math.max(96, Math.round(rawH / 16) * 16);
  const singleEye = deviceType === 'QUEST';
  let bitRate = width >= 960 ? 1_800_000 : fps <= 6 ? 600_000 : 1_000_000;
  if (fleetSize >= 10 && width <= 480) {
    bitRate = Math.min(bitRate, 450_000);
  }
  const quality = opts?.quality ?? 45;
  // ffmpeg mjpeg -q:v: 2(최고) ~ 31(최저). quality 35→10, 45→8, 55→6
  const qscale = Math.max(3, Math.min(14, Math.round(16 - quality * 0.18)));
  return { fps, width, height, bitRate, qscale, singleEye };
}

interface MirrorSession {
  active: boolean;
  timer?: NodeJS.Timeout;
  ip: string;
  profile: MirrorProfile;
  procs: ChildProcess[];
  startedAt: number;
  lastFrameAt: number;
}

/**
 * Unity SDK 미탑재 앱(YouTube, 타사 앱, Quest 홈 등)을 위한 무선 ADB 화면 미러링 폴백.
 * - PC에 ffmpeg가 있으면 Quest `screenrecord --output-format=h264` → ffmpeg MJPEG 파이프로 전송
 * - 미지원 시 기존 `screencap` 스냅샷 루프로 자동 폴백
 */
export class AdbMirrorManager {
  private readonly sessions = new Map<string, MirrorSession>();
  private readonly wanted = new Map<string, AdbMirrorOptions | undefined>();
  private readonly agentFrameUntil = new Map<string, number>();
  private readonly ffmpegBin = resolveFfmpegBin();

  constructor(
    private readonly adb: AdbExecutor,
    private readonly onFrame: (frame: AdbFramePayload) => void,
    private readonly log: (msg: string) => void = () => undefined,
    private readonly onStatus: (status: MirrorStatusInfo) => void = () => undefined,
  ) {}

  private emitStatus(
    serial: string,
    stage: MirrorStage,
    detail: string,
    method?: MirrorStatusInfo['method'],
    attempt?: number,
  ): void {
    this.onStatus({ serial, stage, method, detail, attempt, updatedAt: Date.now() });
  }

  notifyAgentFrame(serial: string): void {
    this.agentFrameUntil.set(serial, Date.now() + AGENT_FRAME_SUPPRESS_MS);
    if (this.sessions.has(serial)) {
      this.stopSessionOnly(serial);
    }
  }

  syncDevices(devices: DeviceSnapshot[], enabled: boolean, opts?: AdbMirrorOptions): void {
    const fleetSize = Math.max(devices.length, this.wanted.size);
    let idx = 0;
    for (const d of devices) {
      if (!enabled) {
        this.wanted.delete(d.serial);
        this.agentFrameUntil.delete(d.serial);
        this.stop(d.serial);
        continue;
      }
      this.wanted.set(d.serial, opts);
      const suppressed = Date.now() < (this.agentFrameUntil.get(d.serial) ?? 0);
      // 슬립/미착용(screenOn === false) 또는 Agent 프레임 수신 중에는 무선 채널 보호를 위해 대기
      if (d.sdkConnected || suppressed || d.status !== 'ONLINE' || d.ip === '0.0.0.0' || d.screenOn === false) {
        this.stopSessionOnly(d.serial);
        if (d.status === 'ONLINE' && d.screenOn === false) {
          this.emitStatus(d.serial, 'sleeping', '슬립(화면 꺼짐) — 깨우면 자동 수신');
        }
      } else {
        this.start(d.serial, d.ip, opts, idx * 250, d.deviceType, fleetSize);
        idx++;
      }
    }
  }

  onDeviceUpdate(d: DeviceSnapshot): void {
    const isWanted = this.wanted.has(d.serial);
    const opts = this.wanted.get(d.serial);
    const s = this.sessions.get(d.serial);
    const suppressed = Date.now() < (this.agentFrameUntil.get(d.serial) ?? 0);
    if (d.sdkConnected || suppressed || d.status !== 'ONLINE' || d.ip === '0.0.0.0' || d.screenOn === false) {
      if (s) this.stopSessionOnly(d.serial);
      if (isWanted && d.status === 'ONLINE' && d.screenOn === false) {
        this.emitStatus(d.serial, 'sleeping', '슬립(화면 꺼짐) — 깨우면 자동 수신');
      }
      return;
    }
    if (s) {
      s.ip = d.ip;
    } else if (isWanted) {
      this.start(d.serial, d.ip, opts, 0, d.deviceType, Math.max(1, this.wanted.size));
    }
  }

  forceStart(device: DeviceSnapshot, opts?: AdbMirrorOptions): void {
    this.agentFrameUntil.delete(device.serial);
    this.wanted.set(device.serial, opts);
    if (device.status !== 'ONLINE' || device.ip === '0.0.0.0' || device.screenOn === false) return;
    const existing = this.sessions.get(device.serial);
    if (existing?.active && existing.lastFrameAt > 0 && Date.now() - existing.lastFrameAt < 10_000) {
      return;
    }
    if (existing) {
      this.stopSessionOnly(device.serial);
    }
    this.start(device.serial, device.ip, opts, 0, device.deviceType, Math.max(1, this.wanted.size));
  }

  start(
    serial: string,
    ip: string,
    opts?: AdbMirrorOptions,
    initialDelayMs = 0,
    deviceType = 'QUEST',
    fleetSize = Math.max(1, this.wanted.size),
  ): void {
    if ((!this.adb.captureScreen && !this.ffmpegBin) || ip === '0.0.0.0') return;
    const profile = resolveMirrorProfile(opts, deviceType, fleetSize);
    const existing = this.sessions.get(serial);
    if (existing?.active) {
      existing.ip = ip;
      const changed =
        existing.profile.fps !== profile.fps ||
        existing.profile.width !== profile.width ||
        existing.profile.height !== profile.height ||
        existing.profile.bitRate !== profile.bitRate ||
        existing.profile.singleEye !== profile.singleEye;
      if (!changed) return;
      this.stopSessionOnly(serial);
    }
    const state: MirrorSession = { active: true, ip, profile, procs: [], startedAt: Date.now(), lastFrameAt: 0 };
    this.sessions.set(serial, state);
    this.log(
      `[adb-mirror] started for ${serial} (${ip}, mode=${
        this.ffmpegBin ? `h264-${profile.width}x${profile.height}@${profile.fps}fps` : 'screencap'
      })`,
    );
    if (initialDelayMs > 0) {
      this.emitStatus(serial, 'adb_connecting', '무선 ADB 순차 연결 대기 중…');
      state.timer = setTimeout(() => {
        if (state.active) void this.loop(serial, state);
      }, initialDelayMs);
    } else {
      this.emitStatus(serial, 'adb_connecting', '무선 ADB 연결 준비 중…');
      void this.loop(serial, state);
    }
  }

  stop(serial: string, silent = false): void {
    this.wanted.delete(serial);
    this.agentFrameUntil.delete(serial);
    this.stopSessionOnly(serial);
    if (!silent) {
      this.emitStatus(serial, 'idle', '모니터링 꺼짐');
    }
  }

  private stopSessionOnly(serial: string): void {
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
    this.wanted.clear();
    this.agentFrameUntil.clear();
    for (const serial of [...this.sessions.keys()]) this.stopSessionOnly(serial);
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
      let sentScreencap = false;
      this.emitStatus(serial, 'screencap_starting', '정지 화면(screencap) 방식으로 전환 중…');
      while (state.active && Date.now() < deadline) {
        try {
          const png = await this.adb.captureScreen({ serial, ip: state.ip });
          if (!state.active) return;
          consecutiveFailures = 0;
          if (png.length > 0) {
            // 무압축 원본 PNG(수 MB) 폭주 방지: ffmpeg 가 있으면 저용량 JPEG 로 축소 변환
            const outW = state.profile.singleEye ? Math.round(state.profile.width / 2) : state.profile.width;
            const jpeg = this.ffmpegBin
              ? await transcodePngToJpeg(png, this.ffmpegBin, outW, state.profile.qscale, state.profile.singleEye)
              : null;
            if (!state.active) return;
            const now = Date.now();
            state.lastFrameAt = now;
            if (!sentScreencap) {
              sentScreencap = true;
              this.emitStatus(serial, 'streaming', '수신 중 (ADB 캡처)', 'SCREENCAP');
            }
            this.onFrame({
              serial,
              timestamp: now,
              width: jpeg ? outW : 0,
              height: 0,
              data: jpeg ?? png,
              mimeType: jpeg ? 'image/jpeg' : 'image/png',
              singleEye: Boolean(jpeg && state.profile.singleEye),
            });
          }
        } catch (e) {
          consecutiveFailures++;
          sentScreencap = false;
          const msg = e instanceof Error ? e.message : String(e);
          this.emitStatus(serial, 'retrying', `무선 ADB 캡처 재시도 중… (${consecutiveFailures}회)`, undefined, consecutiveFailures);
          if (consecutiveFailures >= 5) {
            this.log(`[adb-mirror] screencap failed 5 times for ${serial} (${msg}); backing off 10s`);
            consecutiveFailures = 0;
            await new Promise<void>((resolve) => {
              state.timer = setTimeout(resolve, 10_000);
            });
            continue;
          }
          await new Promise<void>((resolve) => {
            state.timer = setTimeout(resolve, consecutiveFailures * 1_000);
          });
          continue;
        }
        if (!state.active) return;
        const nextDelayMs =
          this.sessions.size >= 8 ? 2_500 + Math.floor(Math.random() * 600) : SCREENCAP_FALLBACK_INTERVAL_MS;
        await new Promise<void>((resolve) => {
          state.timer = setTimeout(resolve, nextDelayMs);
        });
      }
    }
  }

  private runH264Stream(serial: string, state: MirrorSession, ffmpegBin: string, firstRun: boolean): Promise<number> {
    const adbBin = resolveAdbBin() ?? 'adb';
    const target = `${state.ip}:5555`;

    const startPipeline = (resolve: (n: number) => void) => {
      if (!state.active) return resolve(0);
      this.emitStatus(serial, 'h264_starting', 'H.264 영상 스트림 시작 중…');
      let framesSent = 0;
      const { fps, width, height, bitRate, qscale, singleEye } = state.profile;
      const outWidth = singleEye ? Math.round(width / 2) : width;
      const vfFilter = singleEye ? `crop=iw/2:ih:0:0,fps=${fps}` : `fps=${fps}`;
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
          '-threads',
          '1',
          '-filter_threads',
          '1',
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
          vfFilter,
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

      let done = false;
      let stallTimer: NodeJS.Timeout | undefined;
      const resetStallWatchdog = () => {
        if (stallTimer) clearTimeout(stallTimer);
        const timeoutMs = framesSent === 0 ? INITIAL_FRAME_TIMEOUT_MS : STREAM_STALL_TIMEOUT_MS;
        stallTimer = setTimeout(() => {
          if (done || !state.active) return;
          this.log(`[adb-mirror] h264 stream stalled for ${serial}; restarting pipeline`);
          finish();
        }, timeoutMs);
      };
      resetStallWatchdog();

      let buf: Buffer = Buffer.alloc(0);
      ffProc.stdout.on('data', (chunk: Buffer) => {
        if (!state.active || done) return;
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        if (buf.length > MAX_STREAM_BUF_BYTES) {
          buf = Buffer.alloc(0);
          return;
        }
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
          resetStallWatchdog();
          const now = Date.now();
          state.lastFrameAt = now;
          if (framesSent === 1) {
            this.emitStatus(serial, 'streaming', '수신 중 (ADB H.264)', 'H264');
          }
          this.onFrame({
            serial,
            timestamp: now,
            width: outWidth,
            height,
            data: jpeg,
            mimeType: 'image/jpeg',
            singleEye,
          });
        }
      });

      const finish = () => {
        if (done) return;
        done = true;
        if (stallTimer) clearTimeout(stallTimer);
        const p1 = state.procs.indexOf(adbProc);
        if (p1 !== -1) state.procs.splice(p1, 1);
        const p2 = state.procs.indexOf(ffProc);
        if (p2 !== -1) state.procs.splice(p2, 1);
        try {
          adbProc.stdout.unpipe(ffProc.stdin);
        } catch {
          /* ignore */
        }
        try {
          ffProc.stdin.destroy();
        } catch {
          /* ignore */
        }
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
      this.emitStatus(serial, 'adb_connecting', '무선 ADB 연결 중…');
      const connect = spawn(adbBin, ['connect', target], { stdio: 'ignore' });
      state.procs.push(connect);
      let connectDone = false;
      const removeConnect = () => {
        const idx = state.procs.indexOf(connect);
        if (idx !== -1) state.procs.splice(idx, 1);
      };
      const connectTimer = setTimeout(() => {
        if (connectDone) return;
        connectDone = true;
        removeConnect();
        try {
          connect.kill();
        } catch {
          /* ignore */
        }
        this.emitStatus(serial, 'retrying', '무선 ADB 응답 지연 — 캡처 방식 전환 중…');
        resolve(0);
      }, ADB_CONNECT_TIMEOUT_MS);
      connect.on('close', () => {
        if (connectDone) return;
        connectDone = true;
        clearTimeout(connectTimer);
        removeConnect();
        startPipeline(resolve);
      });
      connect.on('error', () => {
        if (connectDone) return;
        connectDone = true;
        clearTimeout(connectTimer);
        removeConnect();
        this.emitStatus(serial, 'retrying', '무선 ADB 연결 실패 — 캡처 방식 전환 중…');
        resolve(0);
      });
    });
  }
}
