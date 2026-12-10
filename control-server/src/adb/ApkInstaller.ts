import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ApkInstallDeviceProgress,
  ApkInstallPhase,
  ApkInstallProgressEvent,
  DeviceSnapshot,
} from '../types/protocol';
import { resolveAdbBin } from './AdbBackupExecutor';
import {
  AGENT_PKG,
  escapeXml,
  grantAgentPermissions,
  pickMatchingLanIp,
  resolveAgentApk,
} from './UsbProvisioner';

const execFileAsync = promisify(execFile);

export { resolveAgentApk as resolveBundledAgentApk };

export interface ApkDeviceInstallResult {
  serial: string;
  alias: string;
  transport: 'USB' | 'WIFI_ADB' | 'NONE';
  targetId: string;
  success: boolean;
  message: string;
  durationMs: number;
}

export interface BatchApkInstallSummary {
  ok: boolean;
  total: number;
  succeeded: number;
  failed: number;
  results: ApkDeviceInstallResult[];
  message: string;
}

export interface BatchApkInstallOptions {
  apkPath: string;
  devices: DeviceSnapshot[];
  /** 선택된 시리얼 목록. 비어 있거나 undefined 이면 전체 기기 + 미등록 USB 기기까지 포함 */
  selectedSerials?: string[];
  /** 서명 불일치(INSTALL_FAILED_UPDATE_INCOMPATIBLE) 시 기존 패키지 제거 후 재설치 여부 */
  reinstallOnConflict?: boolean;
  /** 무선 ADB 동시 설치 최대 개수 (핫스팟/공유기 대역폭 보호, 기본 3) */
  wifiConcurrency?: number;
  /** USB 동시 설치 최대 개수 (기본 4) */
  usbConcurrency?: number;
  /** 기기당 설치 제한 시간 ms (대용량 Unity APK 대비 기본 5분) */
  perDeviceTimeoutMs?: number;
  /** Agent APK 업데이트 모드 여부 (권한 부여 및 서비스 재시작 자동 수행) */
  isAgentUpdate?: boolean;
  jobId?: string;
  label?: string;
  onProgress?: (ev: ApkInstallProgressEvent) => void;
  wsPort?: number;
  log?: (msg: string) => void;
}

interface ResolvedTarget {
  serial: string;
  alias: string;
  ip?: string;
  transport: 'USB' | 'WIFI_ADB' | 'NONE';
  adbTarget: string;
  failReason?: string;
}

async function runAdb(adb: string, args: string[], timeoutMs = 30_000): Promise<string> {
  const { stdout, stderr } = await execFileAsync(adb, args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return `${stdout}\n${stderr}`.trim();
}

async function detectPackageNameFromInstallError(errText: string): Promise<string | undefined> {
  const m = errText.match(/Package\s+([a-zA-Z0-9_.]+)\s+signatures do not match/i);
  return m?.[1];
}

async function configureAgentPostInstall(
  adb: string,
  adbTarget: string,
  serial: string,
  alias: string,
  deviceIp: string | undefined,
  wsPort: number,
): Promise<void> {
  await grantAgentPermissions(adb, adbTarget);

  let effectiveIp = deviceIp && deviceIp !== '0.0.0.0' ? deviceIp : undefined;
  if (!effectiveIp) {
    const out = await runAdb(adb, ['-s', adbTarget, 'shell', 'ip', '-4', 'addr', 'show', 'wlan0'], 5_000).catch(
      () => '',
    );
    effectiveIp = out.match(/inet\s+(\d+\.\d+\.\d+\.\d+)/)?.[1];
  }

  const serverIp = pickMatchingLanIp(effectiveIp);
  if (serverIp) {
    const serverUrl = `ws://${serverIp}:${wsPort}`;
    const prefsXml =
      `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>` +
      `<map><string name="serverUrl">${escapeXml(serverUrl)}</string>` +
      `<string name="alias">${escapeXml(alias)}</string>` +
      `<string name="serial">${escapeXml(serial)}</string></map>`;
    const b64 = Buffer.from(prefsXml, 'utf8').toString('base64');
    await runAdb(
      adb,
      [
        '-s',
        adbTarget,
        'shell',
        `run-as ${AGENT_PKG} sh -c 'mkdir -p shared_prefs && echo ${b64} | base64 -d > shared_prefs/questmdm_agent.xml'`,
      ],
      6_000,
    ).catch(() => '');
    await runAdb(
      adb,
      [
        '-s',
        adbTarget,
        'shell',
        'am',
        'broadcast',
        '-a',
        'com.questmdm.agent.action.PROVISION',
        '-n',
        `${AGENT_PKG}/.receiver.BootReceiver`,
        '-f',
        '0x00000020',
        '--es',
        'serverUrl',
        serverUrl,
        '--es',
        'alias',
        alias,
        '--es',
        'serial',
        serial,
      ],
      8_000,
    ).catch(() => '');
  } else {
    await runAdb(
      adb,
      [
        '-s',
        adbTarget,
        'shell',
        'am',
        'start-foreground-service',
        '-n',
        `${AGENT_PKG}/.service.AgentForegroundService`,
        '-a',
        'com.questmdm.agent.action.START',
      ],
      8_000,
    ).catch(() => '');
  }

  // USB로 연결된 기기라면 무선 ADB(5555)도 함께 켜 둔다
  if (!adbTarget.includes(':')) {
    const curPort = await runAdb(adb, ['-s', adbTarget, 'shell', 'getprop', 'service.adb.tcp.port'], 5_000).catch(
      () => '',
    );
    if (curPort.trim() !== '5555') {
      await runAdb(adb, ['-s', adbTarget, 'tcpip', '5555'], 8_000).catch(() => '');
    }
  }
}

async function runPool<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx]);
      }
    }),
  );
  return results;
}

export async function installApkBatch(opts: BatchApkInstallOptions): Promise<BatchApkInstallSummary> {
  const log = opts.log ?? (() => undefined);
  const adb = resolveAdbBin();
  if (!adb) {
    return {
      ok: false,
      total: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      message: '관제 PC에서 adb.exe를 찾을 수 없습니다.',
    };
  }
  if (!fs.existsSync(opts.apkPath)) {
    return {
      ok: false,
      total: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      message: `APK 파일을 찾을 수 없습니다: ${opts.apkPath}`,
    };
  }

  const usbReady = new Set<string>();
  const usbUnauth = new Set<string>();
  try {
    const devOut = await runAdb(adb, ['devices'], 10_000);
    for (const raw of devOut.split(/\r?\n/).slice(1)) {
      const line = raw.trim();
      if (!line) continue;
      const [id, state] = line.split(/\s+/);
      if (!id || id.includes(':')) continue;
      if (state === 'device') usbReady.add(id);
      else if (state === 'unauthorized') usbUnauth.add(id);
    }
  } catch (e) {
    return {
      ok: false,
      total: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      message: `adb devices 조회 실패: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const bySerial = new Map<string, DeviceSnapshot>(opts.devices.map((d) => [d.serial, d]));
  const wantedSerials: string[] = [];

  if (opts.selectedSerials && opts.selectedSerials.length > 0) {
    for (const s of opts.selectedSerials) {
      if (!wantedSerials.includes(s)) wantedSerials.push(s);
    }
  } else {
    for (const d of opts.devices) {
      wantedSerials.push(d.serial);
    }
    // 아직 대시보드에 미등록된 신규 USB 연결 기기까지 자동 포함
    for (const usbSerial of usbReady) {
      if (!bySerial.has(usbSerial)) wantedSerials.push(usbSerial);
    }
  }

  if (wantedSerials.length === 0) {
    return {
      ok: false,
      total: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      message: '설치할 대상 기기가 없습니다. 기기를 켜거나 USB 케이블을 연결해 주세요.',
    };
  }

  const targets: ResolvedTarget[] = wantedSerials.map((serial) => {
    const snap = bySerial.get(serial);
    const alias = snap?.alias || `Quest-${serial.slice(-4)}`;
    const ip = snap?.ip && snap.ip !== '0.0.0.0' && !snap.ip.startsWith('127.') ? snap.ip : undefined;

    if (usbReady.has(serial)) {
      return { serial, alias, ip, transport: 'USB', adbTarget: serial };
    }
    if (ip) {
      return { serial, alias, ip, transport: 'WIFI_ADB', adbTarget: `${ip}:5555` };
    }
    if (usbUnauth.has(serial)) {
      return {
        serial,
        alias,
        transport: 'NONE',
        adbTarget: serial,
        failReason: '헤드셋 내 [USB 디버깅 허용] 미승인',
      };
    }
    return {
      serial,
      alias,
      transport: 'NONE',
      adbTarget: serial,
      failReason: 'USB 미연결 및 유효한 Wi-Fi IP 없음',
    };
  });

  const timeoutMs = opts.perDeviceTimeoutMs ?? 300_000;
  const reinstall = opts.reinstallOnConflict !== false;
  const wsPort = opts.wsPort ?? 8080;
  const jobId = opts.jobId || randomUUID();
  const label = opts.label || path.basename(opts.apkPath);
  const deviceProgress = new Map<string, ApkInstallDeviceProgress>();
  for (const t of targets) {
    deviceProgress.set(t.serial, {
      serial: t.serial,
      alias: t.alias,
      transport: t.transport,
      phase: t.transport === 'NONE' ? 'error' : 'queued',
      message: t.transport === 'NONE' ? (t.failReason ?? '연결 경로 없음') : '설치 대기 중…',
      ...(t.transport === 'NONE' ? { durationMs: 0 } : {}),
    });
  }

  const emitProgress = (serial?: string, phase?: ApkInstallPhase, message?: string, durationMs?: number) => {
    if (serial && phase && message !== undefined) {
      const cur = deviceProgress.get(serial);
      if (cur) {
        deviceProgress.set(serial, {
          ...cur,
          phase,
          message,
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
      }
    }
    if (!opts.onProgress) return;
    const list = targets.map((t) => deviceProgress.get(t.serial)!);
    const total = list.length;
    let succeeded = 0;
    let failed = 0;
    let score = 0;
    for (const item of list) {
      if (item.phase === 'done') {
        succeeded++;
        score += 1;
      } else if (item.phase === 'error') {
        failed++;
        score += 1;
      } else if (item.phase === 'configuring') {
        score += 0.85;
      } else if (item.phase === 'installing') {
        score += 0.55;
      } else if (item.phase === 'connecting') {
        score += 0.2;
      }
    }
    const completed = succeeded + failed;
    const percent =
      total === 0
        ? 100
        : completed >= total
          ? 100
          : Math.max(5, Math.min(98, Math.round((score / total) * 100)));
    opts.onProgress({
      jobId,
      isAgentUpdate: opts.isAgentUpdate === true,
      label,
      total,
      completed,
      succeeded,
      failed,
      percent,
      devices: list,
      timestamp: Date.now(),
    });
  };

  emitProgress();

  const installOne = async (t: ResolvedTarget): Promise<ApkDeviceInstallResult> => {
    const started = Date.now();
    if (t.transport === 'NONE') {
      return {
        serial: t.serial,
        alias: t.alias,
        transport: 'NONE',
        targetId: t.adbTarget,
        success: false,
        message: t.failReason ?? '연결 경로 없음',
        durationMs: 0,
      };
    }

    try {
      if (t.transport === 'WIFI_ADB') {
        emitProgress(t.serial, 'connecting', `무선 ADB(${t.ip}) 연결 중…`);
        const connOut = await runAdb(adb, ['connect', t.adbTarget], 10_000).catch((e) =>
          e instanceof Error ? e.message : String(e),
        );
        if (!/connected to|already connected/i.test(connOut)) {
          await runAdb(adb, ['disconnect', t.adbTarget], 5_000).catch(() => '');
          const retryOut = await runAdb(adb, ['connect', t.adbTarget], 10_000);
          if (!/connected to|already connected/i.test(retryOut)) {
            const failMsg = `무선 ADB(${t.adbTarget}) 연결 실패 — 최초 1회 USB 연결로 tcpip 5555 활성화가 필요합니다 (${retryOut})`;
            const durationMs = Date.now() - started;
            emitProgress(t.serial, 'error', failMsg, durationMs);
            return {
              serial: t.serial,
              alias: t.alias,
              transport: 'WIFI_ADB',
              targetId: t.adbTarget,
              success: false,
              message: failMsg,
              durationMs,
            };
          }
        }
      }

      log(`[apk-install] ${t.alias} (${t.transport} ${t.adbTarget}) installing ${path.basename(opts.apkPath)}...`);
      emitProgress(
        t.serial,
        'installing',
        opts.isAgentUpdate ? 'Agent APK 전송 및 설치 중…' : 'APK 전송 및 설치 중…',
      );

      const doInstall = () => runAdb(adb, ['-s', t.adbTarget, 'install', '-r', '-d', '-g', opts.apkPath], timeoutMs);

      let out: string;
      try {
        out = await doInstall();
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (reinstall && /INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i.test(errMsg)) {
          const conflictPkg = opts.isAgentUpdate
            ? AGENT_PKG
            : await detectPackageNameFromInstallError(errMsg);
          if (conflictPkg) {
            log(`[apk-install] ${t.alias}: signature mismatch on ${conflictPkg}, uninstalling & retrying`);
            emitProgress(t.serial, 'installing', '서명 충돌 감지 — 기존 앱 제거 후 재설치 중…');
            await runAdb(adb, ['-s', t.adbTarget, 'uninstall', conflictPkg], 20_000).catch(() => '');
            out = await doInstall();
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }

      if (!/Success/i.test(out)) {
        const failMsg = out.slice(0, 200) || 'APK 설치 실패';
        const durationMs = Date.now() - started;
        emitProgress(t.serial, 'error', failMsg, durationMs);
        return {
          serial: t.serial,
          alias: t.alias,
          transport: t.transport,
          targetId: t.adbTarget,
          success: false,
          message: failMsg,
          durationMs,
        };
      }

      if (opts.isAgentUpdate) {
        emitProgress(t.serial, 'configuring', 'Agent 권한 부여 및 관제 서버 재연결 중…');
        await configureAgentPostInstall(adb, t.adbTarget, t.serial, t.alias, t.ip, wsPort);
      }

      const okMsg = `${t.transport === 'USB' ? 'USB' : `무선 ADB(${t.ip})`} 설치 완료`;
      const durationMs = Date.now() - started;
      emitProgress(t.serial, 'done', okMsg, durationMs);
      return {
        serial: t.serial,
        alias: t.alias,
        transport: t.transport,
        targetId: t.adbTarget,
        success: true,
        message: okMsg,
        durationMs,
      };
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 220);
      const durationMs = Date.now() - started;
      emitProgress(t.serial, 'error', msg, durationMs);
      return {
        serial: t.serial,
        alias: t.alias,
        transport: t.transport,
        targetId: t.adbTarget,
        success: false,
        message: msg,
        durationMs,
      };
    }
  };

  const usbTargets = targets.filter((t) => t.transport === 'USB');
  const wifiTargets = targets.filter((t) => t.transport === 'WIFI_ADB');
  const noneTargets = targets.filter((t) => t.transport === 'NONE');

  // USB 와 무선 ADB 풀을 동시에 돌리되, 무선은 공유기/핫스팟 보호를 위해 동시 개수를 제한한다
  const [usbRes, wifiRes, noneRes] = await Promise.all([
    runPool(usbTargets, opts.usbConcurrency ?? 4, installOne),
    runPool(wifiTargets, opts.wifiConcurrency ?? 3, installOne),
    Promise.all(noneTargets.map(installOne)),
  ]);

  const byResSerial = new Map<string, ApkDeviceInstallResult>();
  for (const r of [...usbRes, ...wifiRes, ...noneRes]) {
    byResSerial.set(r.serial, r);
  }
  const results = wantedSerials.map((s) => byResSerial.get(s)!).filter(Boolean);
  const succeeded = results.filter((r) => r.success).length;
  const failed = results.length - succeeded;

  return {
    ok: failed === 0 && succeeded > 0,
    total: results.length,
    succeeded,
    failed,
    results,
    message: `APK 일괄 설치 완료: 성공 ${succeeded}대 / 전체 ${results.length}대${failed > 0 ? ` (실패 ${failed}대)` : ''}`,
  };
}
