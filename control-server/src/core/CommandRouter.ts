import { randomUUID } from 'node:crypto';
import type { AdbExecutor } from '../adb/AdbBackupExecutor';
import { pickMatchingLanIp } from '../adb/UsbProvisioner';
import {
  COMMAND_ACK_TIMEOUT_MS,
  EXECUTION_MATRIX,
  adbFallbackShell,
  type AgentOutcome,
  type CommandAckMessage,
  type CommandMessage,
  type CommandParams,
  type CommandRequest,
  type DeviceCommandResult,
  type DeviceSnapshot,
} from '../types/protocol';
import type { DeviceProfileRegistry } from '../devices/profiles';
import type { DeviceRegistry } from './DeviceRegistry';

export interface CommandRouterOptions {
  /** Agent ACK 대기 시간 (기본 3초) */
  ackTimeoutMs?: number;
  log?: (msg: string) => void;
}

/** STOP_APP 에서 패키지 생략 시 ADB 로 절대 강제 종료하면 안 되는 시스템 패키지 접두사 */
const PROTECTED_PREFIXES = ['com.android.', 'com.oculus.', 'com.meta.', 'android', 'com.questmdm.agent'];

interface Pending {
  resolve: (ack: CommandAckMessage) => void;
  timer: NodeJS.Timeout;
}

/**
 * Agent 우선 실행 → ACK 3초 타임아웃/FAILED/UNSUPPORTED 시 ADB 자동 폴백.
 * 실행 경로는 protocol.ts 의 EXECUTION_MATRIX 가 결정한다.
 *
 *   AGENT_ONLY      : Agent 만 (SET_KIOSK)
 *   AGENT_THEN_ADB  : Agent → 실패 시 ADB (LAUNCH/STOP/WAKE)
 *   ADB_PREFERRED   : ADB 직행 (REBOOT)
 *
 * "ALL" 명령도 기기마다 개별 commandId 를 발급하며 기기들을 병렬 처리한다.
 */
export class CommandRouter {
  private readonly pending = new Map<string, Pending>();
  private readonly ackTimeoutMs: number;
  private readonly log: (msg: string) => void;

  constructor(
    private readonly registry: DeviceRegistry,
    private readonly adb: AdbExecutor,
    opts: CommandRouterOptions = {},
    private readonly profiles?: DeviceProfileRegistry,
  ) {
    this.ackTimeoutMs = opts.ackTimeoutMs ?? COMMAND_ACK_TIMEOUT_MS;
    this.log = opts.log ?? (() => undefined);
  }

  /** Agent 로부터 COMMAND_ACK 수신 시 호출 */
  handleAck(ack: CommandAckMessage): void {
    const p = this.pending.get(ack.commandId);
    if (!p) return; // 이미 타임아웃 처리됨 (늦은 ACK)
    clearTimeout(p.timer);
    this.pending.delete(ack.commandId);
    p.resolve(ack);
  }

  async dispatch(req: CommandRequest): Promise<DeviceCommandResult[]> {
    const targets = this.registry.resolveTargets(req.target);
    return Promise.all(targets.map((d) => this.executeOne(d, req.action, req.params ?? {})));
  }

  // ───────────────────────────────────────────────────────── per device

  private async executeOne(
    dev: DeviceSnapshot,
    action: CommandRequest['action'],
    rawParams: CommandParams,
  ): Promise<DeviceCommandResult> {
    const started = Date.now();
    const params = this.normalizeParamsForDevice(dev, action, rawParams);
    const path = EXECUTION_MATRIX[action];
    const done = (
      route: DeviceCommandResult['route'],
      success: boolean,
      agentOutcome: AgentOutcome,
      message: string,
    ): DeviceCommandResult => ({
      serial: dev.serial,
      alias: dev.alias,
      action,
      route,
      success,
      agentOutcome,
      message,
      durationMs: Date.now() - started,
    });

    // ── 0) 프로파일 capability 게이트 (끄기 요청은 항상 허용) ──
    const profile = this.profiles?.get(dev.deviceType);
    const cap = action === 'SET_KIOSK' ? 'kiosk' : action === 'SET_MIRROR' ? 'mirror' : null;
    if (profile && cap && !profile.capabilities[cap] && params.enabled !== false && params.enableKiosk !== false) {
      return done('NONE', false, null, `${profile.label} 은(는) ${action} 을(를) 지원하지 않습니다`);
    }

    // ── 1) Agent 단계 ──
    let agentOutcome: AgentOutcome = null;
    let agentMessage = '';

    if (path !== 'ADB_PREFERRED') {
      if (!this.registry.getSocket(dev.serial)) {
        agentOutcome = 'OFFLINE';
        agentMessage = 'agent not connected';
      } else {
        const ack = await this.sendToAgent(dev.serial, action, params);
        if (ack === 'TIMEOUT') {
          agentOutcome = 'TIMEOUT';
          agentMessage = `no ACK within ${this.ackTimeoutMs}ms`;
        } else {
          agentOutcome = ack.status;
          agentMessage = ack.message;
          if (ack.status === 'SUCCESS') return done('AGENT', true, agentOutcome, ack.message);
        }
      }
      this.log(`[router] ${dev.alias} ${action}: agent=${agentOutcome} (${agentMessage})`);

      if (path === 'AGENT_ONLY') {
        return done('NONE', false, agentOutcome, `agent-only action failed: ${agentMessage}`);
      }
      if (agentOutcome === 'FAILED' && agentMessage.startsWith('package not installed:')) {
        return done('AGENT', false, agentOutcome, `미설치 기기 (건너뜀): ${agentMessage.replace('package not installed: ', '')}`);
      }
    }

    // ── 2) ADB 폴백 단계 ──
    const adbParams = this.resolveAdbParams(dev, action, params);
    const shell = adbFallbackShell(action, adbParams);
    if (!shell) {
      return done('NONE', false, agentOutcome, `no ADB fallback available (${agentMessage || 'missing params'})`);
    }
    if (!isUsableIp(dev.ip)) {
      return done('NONE', false, agentOutcome, `ADB fallback impossible: no valid IP (ip=${dev.ip}); ${agentMessage}`);
    }

    try {
      this.log(`[router] ${dev.alias} ${action}: ADB fallback → ${shell}`);
      // REBOOT / SHUTDOWN 은 명령 직후 기기가 연결을 끊으므로 '연결 끊김'을 성공으로 본다
      const out = await this.adb.run({ serial: dev.serial, ip: dev.ip }, shell, {
        expectDisconnect: action === 'REBOOT_DEVICE' || action === 'SHUTDOWN_DEVICE',
      });
      const note =
        action === 'LAUNCH_APP' && params.enableKiosk !== undefined
          ? ' (kiosk/scene options NOT applied via ADB)'
          : '';
      const summary = summarizeAdbOutput(action, adbParams.packageName, out);
      if (!summary.ok) {
        return done('ADB', false, agentOutcome, `ADB failed: ${summary.text}; agent: ${agentMessage || 'n/a'}`);
      }
      return done('ADB', true, agentOutcome, `ADB ok${note}${summary.text ? `: ${summary.text}` : ''}`);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      return done('ADB', false, agentOutcome, `ADB failed: ${m}; agent: ${agentMessage || 'n/a'}`);
    }
  }

  /**
   * OPEN_URL 에서 호스트가 localhost / 127.0.0.1 / auto 로 들어온 경우
   * 대상 기기 대역과 일치하는 관제 PC의 LAN IP 로 자동 치환한다.
   */
  private normalizeParamsForDevice(
    dev: DeviceSnapshot,
    action: CommandRequest['action'],
    params: CommandParams,
  ): CommandParams {
    if (action !== 'OPEN_URL' || !params.url) return params;
    try {
      const u = new URL(params.url.trim());
      if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === 'auto') {
        const lanIp = pickMatchingLanIp(isUsableIp(dev.ip) ? dev.ip : undefined);
        if (lanIp) {
          u.hostname = lanIp;
          return { ...params, url: u.toString() };
        }
      }
    } catch {
      /* 유효하지 않은 URL 은 하위 검증에서 실패 처리 */
    }
    return params;
  }

  /**
   * - STOP_APP 패키지 생략 시 현재 포그라운드 앱으로 보완 (보호 대상 시스템 패키지는 제외)
   * - OPEN_URL ADB 폴백 시 기기 별칭(?name=<alias>&autojoin=1)을 URL 쿼리에 부착
   */
  private resolveAdbParams(dev: DeviceSnapshot, action: string, params: CommandParams): CommandParams {
    if (action === 'OPEN_URL' && params.url) {
      if (params.appendAlias === false || !dev.alias) return params;
      try {
        const u = new URL(params.url);
        if (!u.searchParams.has('name')) {
          u.searchParams.set('name', dev.alias);
          u.searchParams.set('autojoin', '1');
          u.searchParams.set('autovr', '1');
        }
        return { ...params, url: u.toString() };
      } catch {
        return params;
      }
    }
    if (action !== 'STOP_APP' || params.packageName) return params;
    const fg = dev.foregroundPackage;
    const prefixes = this.profiles?.get(dev.deviceType).protectedPrefixes ?? PROTECTED_PREFIXES;
    if (!fg || prefixes.some((p) => fg.startsWith(p))) return params;
    return { ...params, packageName: fg };
  }

  private sendToAgent(
    serial: string,
    action: CommandRequest['action'],
    params: CommandParams,
  ): Promise<CommandAckMessage | 'TIMEOUT'> {
    const socket = this.registry.getSocket(serial);
    if (!socket) return Promise.resolve('TIMEOUT');

    const cmd: CommandMessage = {
      type: 'COMMAND',
      commandId: randomUUID(),
      target: serial,
      action,
      params,
    };

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(cmd.commandId);
        resolve('TIMEOUT');
      }, this.ackTimeoutMs);
      this.pending.set(cmd.commandId, { resolve, timer });
      try {
        socket.send(JSON.stringify(cmd));
      } catch {
        clearTimeout(timer);
        this.pending.delete(cmd.commandId);
        resolve('TIMEOUT');
      }
    });
  }
}

/** monkey 가 stdout 으로 쏟아내는 디버그/통계 줄 (사용자에게 보일 가치 없음) */
const NOISE_LINE = /^\s*(bash arg|arg|args)\b|^\s*(events injected|## network stats|\/\/ monkey finished|:monkey:|\/\/ activity|\/\/ \[calendar)/i;

/**
 * ADB shell stdout 을 결과 패널에 보여줄 한 줄 요약으로 정리한다.
 * - LAUNCH_APP(monkey): 실행 대상이 없으면("No activities found") 실패로 판정
 * - 그 외: 잡음 줄 제거 후 첫 줄만, 120자 제한
 */
export function summarizeAdbOutput(
  action: string,
  packageName: string | undefined,
  out: string,
): { ok: boolean; text: string } {
  if (action === 'LAUNCH_APP') {
    if (/no activities found|monkey aborted/i.test(out)) {
      return { ok: false, text: `no launchable activity for ${packageName ?? 'package'}` };
    }
    return { ok: true, text: `launched ${packageName ?? 'app'} (monkey)` };
  }
  const first = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !NOISE_LINE.test(l));
  return { ok: true, text: first ? first.slice(0, 120) : '' };
}

function isUsableIp(ip: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip !== '0.0.0.0' && !ip.startsWith('127.');
}
