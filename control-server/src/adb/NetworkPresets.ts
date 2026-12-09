import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DeviceSnapshot } from '../types/protocol';
import { resolveAdbBin } from './AdbBackupExecutor';
import type { WifiSecurity } from './HostWifi';
import {
  connectUsbDeviceWifi,
  forgetWifiNetworks,
  listLanIps,
  listSavedWifiNetworks,
  OFFLINE_WIFI_SHELL,
  parseConnectedWifiSsid,
  shQuote,
  type WifiSyncOptions,
} from './UsbProvisioner';

const execFileAsync = promisify(execFile);

export interface WifiPreset {
  id: string;
  label: string;
  ssid: string;
  password: string;
  security: WifiSecurity;
  isHotspot?: boolean;
  updatedAt: number;
}

export interface ControlPcPreset {
  id: string;
  label: string;
  hostName: string;
  urls: string[];
  updatedAt: number;
}

export interface NetworkPresetsFile {
  version: 1;
  wifiPresets: WifiPreset[];
  pcPresets: ControlPcPreset[];
}

export interface WifiBatchDeviceResult {
  serial: string;
  alias: string;
  transport: 'USB' | 'WIFI_ADB' | 'NONE';
  targetId: string;
  success: boolean;
  deviceWifiIp?: string;
  message: string;
}

export interface WifiBatchSummary {
  ok: boolean;
  mode: 'save_only' | 'connect_now';
  total: number;
  succeeded: number;
  failed: number;
  results: WifiBatchDeviceResult[];
  message: string;
}

async function runAdb(adb: string, args: string[], timeoutMs = 15_000): Promise<string> {
  const { stdout, stderr } = await execFileAsync(adb, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return `${stdout}\n${stderr}`.trim();
}

function normalizeWsUrl(raw: string): string | null {
  const clean = raw.trim();
  if (!clean) return null;
  const withScheme = /^wss?:\/\//i.test(clean) ? clean : `ws://${clean}`;
  try {
    const u = new URL(withScheme);
    if ((u.protocol !== 'ws:' && u.protocol !== 'wss:') || !u.hostname) return null;
    if (!u.port) u.port = '8080';
    return `${u.protocol}//${u.hostname}:${u.port}`;
  } catch {
    return null;
  }
}

export class NetworkPresetsStore {
  private wifiPresets: WifiPreset[] = [];
  private pcPresets: ControlPcPreset[] = [];
  private readonly hostName = os.hostname();

  constructor(private readonly filePath: string) {
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<NetworkPresetsFile>;
      if (Array.isArray(raw.wifiPresets)) {
        this.wifiPresets = raw.wifiPresets.filter(
          (w): w is WifiPreset =>
            Boolean(w && typeof w.id === 'string' && typeof w.ssid === 'string' && w.ssid.trim().length > 0),
        );
      }
      if (Array.isArray(raw.pcPresets)) {
        this.pcPresets = raw.pcPresets.filter(
          (p): p is ControlPcPreset =>
            Boolean(p && typeof p.id === 'string' && typeof p.hostName === 'string' && Array.isArray(p.urls)),
        );
      }
    } catch {
      /* 손상된 파일 무시 후 새로 기록 */
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const data: NetworkPresetsFile = {
        version: 1,
        wifiPresets: this.wifiPresets,
        pcPresets: this.pcPresets,
      };
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      /* ignore write error */
    }
  }

  /** 현재 실행 중인 관제 PC의 호스트명과 활성 LAN/핫스팟 IP들을 자동 기록·갱신한다 */
  syncCurrentHostPc(wsPort: number): ControlPcPreset {
    const activeUrls = listLanIps().map((c) => `ws://${c.ip}:${wsPort}`);
    const existing = this.pcPresets.find((p) => p.hostName.toLowerCase() === this.hostName.toLowerCase());
    if (existing) {
      const merged = [...new Set([...activeUrls, ...existing.urls.map(normalizeWsUrl).filter((x): x is string => Boolean(x))])].slice(0, 10);
      const changed = JSON.stringify(merged) !== JSON.stringify(existing.urls);
      existing.urls = merged;
      if (changed) {
        existing.updatedAt = Date.now();
        this.save();
      }
      return existing;
    }

    const created: ControlPcPreset = {
      id: randomUUID(),
      label: `관제 PC (${this.hostName})`,
      hostName: this.hostName,
      urls: activeUrls,
      updatedAt: Date.now(),
    };
    this.pcPresets.unshift(created);
    this.save();
    return created;
  }

  snapshot(wsPort: number): {
    currentHostName: string;
    currentUrls: string[];
    wifiPresets: WifiPreset[];
    pcPresets: (ControlPcPreset & { isCurrent: boolean })[];
    allKnownServerUrls: string[];
  } {
    this.syncCurrentHostPc(wsPort);
    const currentUrls = listLanIps().map((c) => `ws://${c.ip}:${wsPort}`);
    return {
      currentHostName: this.hostName,
      currentUrls,
      wifiPresets: [...this.wifiPresets].sort((a, b) => b.updatedAt - a.updatedAt),
      pcPresets: this.pcPresets.map((p) => ({
        ...p,
        isCurrent: p.hostName.toLowerCase() === this.hostName.toLowerCase(),
      })),
      allKnownServerUrls: this.getAllKnownServerUrls(wsPort),
    };
  }

  getAllKnownServerUrls(wsPort: number): string[] {
    this.syncCurrentHostPc(wsPort);
    const ordered = new Set<string>();
    for (const c of listLanIps()) {
      ordered.add(`ws://${c.ip}:${wsPort}`);
    }
    for (const pc of this.pcPresets) {
      for (const u of pc.urls) {
        const norm = normalizeWsUrl(u);
        if (norm) ordered.add(norm);
      }
    }
    return [...ordered].slice(0, 12);
  }

  upsertWifiPreset(input: {
    id?: string;
    label?: string;
    ssid: string;
    password?: string;
    security?: WifiSecurity;
    isHotspot?: boolean;
  }): WifiPreset {
    const ssid = input.ssid.trim();
    const password = input.password ?? '';
    const security: WifiSecurity = !password ? 'open' : input.security === 'wpa3' || input.security === 'open' ? input.security : 'wpa2';
    const label = input.label?.trim() || ssid;

    const existing =
      (input.id ? this.wifiPresets.find((w) => w.id === input.id) : undefined) ??
      this.wifiPresets.find((w) => w.ssid === ssid);

    if (existing) {
      existing.label = input.label?.trim() || existing.label || ssid;
      existing.ssid = ssid;
      existing.password = password;
      existing.security = security;
      if (input.isHotspot !== undefined) existing.isHotspot = input.isHotspot;
      existing.updatedAt = Date.now();
      this.save();
      return existing;
    }

    const created: WifiPreset = {
      id: randomUUID(),
      label,
      ssid,
      password,
      security,
      isHotspot: input.isHotspot,
      updatedAt: Date.now(),
    };
    this.wifiPresets.unshift(created);
    this.save();
    return created;
  }

  deleteWifiPreset(id: string): boolean {
    const before = this.wifiPresets.length;
    this.wifiPresets = this.wifiPresets.filter((w) => w.id !== id);
    if (this.wifiPresets.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  upsertPcPreset(input: { id?: string; label?: string; hostName?: string; urls: string[] }): ControlPcPreset | null {
    const cleanUrls = [...new Set(input.urls.map(normalizeWsUrl).filter((x): x is string => Boolean(x)))];
    if (cleanUrls.length === 0) return null;
    const hostName = input.hostName?.trim() || new URL(cleanUrls[0]).hostname;
    const label = input.label?.trim() || `관제 PC (${hostName})`;

    const existing =
      (input.id ? this.pcPresets.find((p) => p.id === input.id) : undefined) ??
      this.pcPresets.find((p) => p.hostName.toLowerCase() === hostName.toLowerCase());

    if (existing) {
      existing.label = label;
      existing.hostName = hostName;
      existing.urls = [...new Set([...cleanUrls, ...existing.urls])].slice(0, 10);
      existing.updatedAt = Date.now();
      this.save();
      return existing;
    }

    const created: ControlPcPreset = {
      id: randomUUID(),
      label,
      hostName,
      urls: cleanUrls.slice(0, 10),
      updatedAt: Date.now(),
    };
    this.pcPresets.push(created);
    this.save();
    return created;
  }

  deletePcPreset(id: string): boolean {
    const target = this.pcPresets.find((p) => p.id === id);
    if (!target || target.hostName.toLowerCase() === this.hostName.toLowerCase()) return false;
    this.pcPresets = this.pcPresets.filter((p) => p.id !== id);
    this.save();
    return true;
  }

  exportBundle(wsPort: number): NetworkPresetsFile {
    this.syncCurrentHostPc(wsPort);
    return {
      version: 1,
      wifiPresets: this.wifiPresets,
      pcPresets: this.pcPresets,
    };
  }

  importBundle(raw: unknown): { wifiAdded: number; pcAdded: number } {
    if (!raw || typeof raw !== 'object') return { wifiAdded: 0, pcAdded: 0 };
    const obj = raw as Partial<NetworkPresetsFile>;
    let wifiAdded = 0;
    let pcAdded = 0;
    if (Array.isArray(obj.wifiPresets)) {
      for (const w of obj.wifiPresets) {
        if (w && typeof w.ssid === 'string' && w.ssid.trim()) {
          this.upsertWifiPreset({
            label: typeof w.label === 'string' ? w.label : w.ssid,
            ssid: w.ssid,
            password: typeof w.password === 'string' ? w.password : '',
            security: w.security,
            isHotspot: Boolean(w.isHotspot),
          });
          wifiAdded++;
        }
      }
    }
    if (Array.isArray(obj.pcPresets)) {
      for (const p of obj.pcPresets) {
        if (p && Array.isArray(p.urls) && p.urls.length > 0) {
          const res = this.upsertPcPreset({
            label: typeof p.label === 'string' ? p.label : undefined,
            hostName: typeof p.hostName === 'string' ? p.hostName : undefined,
            urls: p.urls.filter((u): u is string => typeof u === 'string'),
          });
          if (res) pcAdded++;
        }
      }
    }
    return { wifiAdded, pcAdded };
  }
}

function buildWifiShellCmd(verb: 'add-network' | 'connect-network', wifi: WifiSyncOptions): string {
  const ssid = wifi.ssid.trim();
  const pass = wifi.password ?? '';
  const sec: WifiSecurity = !pass ? 'open' : wifi.security ?? 'wpa2';
  return sec === 'open'
    ? `cmd wifi ${verb} ${shQuote(ssid)} open`
    : `cmd wifi ${verb} ${shQuote(ssid)} ${sec} ${shQuote(pass)}`;
}

/**
 * USB(우선) + 무선 ADB(폴백) 연결된 전체 또는 선택 기기들에
 *  - save_only   : 현재 연결을 끊지 않고 1개 이상의 Wi-Fi/핫스팟 프로필을 기기 OS에 미리 저장
 *  - connect_now : 지정한 Wi-Fi/핫스팟으로 즉시 일괄 전환 (무선 ADB는 응답 반환 후 백그라운드 전환)
 */
export async function applyWifiBatch(opts: {
  wifiList: WifiSyncOptions[];
  mode: 'save_only' | 'connect_now';
  devices: DeviceSnapshot[];
  selectedSerials?: string[];
  serverHistoryUrls?: string[];
  lockWifi?: boolean;
  log?: (msg: string) => void;
}): Promise<WifiBatchSummary> {
  const lockWifi = opts.lockWifi !== false;
  const log = opts.log ?? (() => undefined);
  const validWifis = opts.wifiList.filter((w) => w.ssid.trim().length > 0);
  if (validWifis.length === 0) {
    return {
      ok: false,
      mode: opts.mode,
      total: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      message: '적용할 Wi-Fi 프리셋이 없습니다.',
    };
  }

  const adb = resolveAdbBin();
  if (!adb) {
    return {
      ok: false,
      mode: opts.mode,
      total: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      message: '관제 PC에서 adb.exe를 찾을 수 없습니다.',
    };
  }

  const usbReady = new Set<string>();
  const usbUnauth = new Set<string>();
  try {
    const out = await runAdb(adb, ['devices'], 8_000);
    for (const raw of out.split(/\r?\n/).slice(1)) {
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
      mode: opts.mode,
      total: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      message: `adb 실행 실패: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const bySerial = new Map<string, DeviceSnapshot>(opts.devices.map((d) => [d.serial, d]));
  const wantedSerials: string[] = [];
  if (opts.selectedSerials && opts.selectedSerials.length > 0) {
    for (const s of opts.selectedSerials) {
      if (!wantedSerials.includes(s)) wantedSerials.push(s);
    }
  } else {
    for (const d of opts.devices) wantedSerials.push(d.serial);
    for (const u of usbReady) {
      if (!bySerial.has(u)) wantedSerials.push(u);
    }
  }

  if (wantedSerials.length === 0) {
    return {
      ok: false,
      mode: opts.mode,
      total: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      message: '대상 기기가 없습니다. 기기를 켜거나 USB로 연결해 주세요.',
    };
  }

  const historyCsv = (opts.serverHistoryUrls ?? []).filter((u) => /^wss?:\/\//i.test(u)).join(',');

  const results = await Promise.all(
    wantedSerials.map(async (serial): Promise<WifiBatchDeviceResult> => {
      const snap = bySerial.get(serial);
      const alias = snap?.alias || `Quest-${serial.slice(-4)}`;
      const ip = snap?.ip && snap.ip !== '0.0.0.0' && !snap.ip.startsWith('127.') ? snap.ip : undefined;

      let transport: 'USB' | 'WIFI_ADB' | 'NONE' = 'NONE';
      let targetId = serial;
      if (usbReady.has(serial)) {
        transport = 'USB';
        targetId = serial;
      } else if (ip) {
        transport = 'WIFI_ADB';
        targetId = `${ip}:5555`;
      } else if (usbUnauth.has(serial)) {
        return {
          serial,
          alias,
          transport: 'NONE',
          targetId: serial,
          success: false,
          message: '헤드셋 내 [USB 디버깅 허용] 미승인',
        };
      } else {
        return {
          serial,
          alias,
          transport: 'NONE',
          targetId: serial,
          success: false,
          message: 'USB 미연결 및 무선 ADB IP 없음',
        };
      }

      try {
        if (transport === 'WIFI_ADB') {
          const conn = await runAdb(adb, ['connect', targetId], 8_000).catch((e) =>
            e instanceof Error ? e.message : String(e),
          );
          if (!/connected to|already connected/i.test(conn)) {
            await runAdb(adb, ['disconnect', targetId], 4_000).catch(() => '');
            const retry = await runAdb(adb, ['connect', targetId], 8_000);
            if (!/connected to|already connected/i.test(retry)) {
              return {
                serial,
                alias,
                transport,
                targetId,
                success: false,
                message: `무선 ADB(${targetId}) 미연결 — 최초 1회 USB 연결이 필요합니다`,
              };
            }
          }
        }

        // 관제 PC URL 히스토리가 있으면 Wi-Fi 전환 전에 미리 기기 Agent에도 심어 둔다
        if (historyCsv) {
          await runAdb(
            adb,
            [
              '-s',
              targetId,
              'shell',
              `am broadcast -a com.questmdm.agent.action.PROVISION -n com.questmdm.agent/.receiver.BootReceiver -f 0x00000020 --es serverHistory ${shQuote(historyCsv)}`,
            ],
            5_000,
          ).catch(() => '');
        }

        const saveCmds: string[] = [
          'svc wifi enable >/dev/null 2>&1 || true',
          'cmd wifi set-wifi-enabled enabled >/dev/null 2>&1 || true',
          'cmd wifi remove-all-suggestions >/dev/null 2>&1 || true',
          OFFLINE_WIFI_SHELL,
        ];
        for (const w of validWifis) {
          saveCmds.push(`${buildWifiShellCmd('add-network', w)} >/dev/null 2>&1 || true`);
          if (w.password && (w.security ?? 'wpa2') === 'wpa2') {
            saveCmds.push(`${buildWifiShellCmd('add-network', { ...w, security: 'wpa3' })} >/dev/null 2>&1 || true`);
          }
        }
        await runAdb(adb, ['-s', targetId, 'shell', saveCmds.join('; ')], 12_000);

        if (opts.mode === 'save_only') {
          if (lockWifi) {
            const allowedSsids = new Set(validWifis.map((w) => w.ssid.trim()));
            const saved = await listSavedWifiNetworks(adb, targetId);
            let activeSsid: string | null = null;
            if (transport === 'WIFI_ADB') {
              const st = await runAdb(adb, ['-s', targetId, 'shell', 'cmd', 'wifi', 'status'], 5_000).catch(() => '');
              activeSsid = parseConnectedWifiSsid(st);
            }
            const strayIds = saved
              .filter((n) => !allowedSsids.has(n.ssid) && (transport !== 'WIFI_ADB' || n.ssid !== activeSsid))
              .map((n) => n.id);
            if (strayIds.length > 0) {
              await forgetWifiNetworks(adb, targetId, strayIds);
            }
          }
          log(`[wifi-preset] saved ${validWifis.length} Wi-Fi network(s) on ${alias} (${transport})`);
          return {
            serial,
            alias,
            transport,
            targetId,
            success: true,
            message: `Wi-Fi ${validWifis.length}개 프로필 저장 완료 (현재 연결 유지)`,
          };
        }

        const primary = validWifis[0];

        if (transport === 'USB') {
          const res = await connectUsbDeviceWifi({ ...primary, lockWifi }, targetId);
          return {
            serial,
            alias,
            transport,
            targetId,
            success: res.ok,
            deviceWifiIp: res.deviceWifiIp,
            message: res.message,
          };
        }

        const saved = await listSavedWifiNetworks(adb, targetId);
        const primaryAdd = buildWifiShellCmd('add-network', primary);
        const primaryAddAlt =
          primary.password && (primary.security ?? 'wpa2') === 'wpa2'
            ? buildWifiShellCmd('add-network', { ...primary, security: 'wpa3' })
            : null;
        const primaryConnect = buildWifiShellCmd('connect-network', primary);
        const wpa3Fallback =
          primary.password && (primary.security ?? 'wpa2') === 'wpa2'
            ? buildWifiShellCmd('connect-network', { ...primary, security: 'wpa3' })
            : null;

        // 무선 ADB에서 즉시 망을 바꾸거나 현재 망을 forget 하면 소켓이 끊겨 타임아웃되므로,
        // 단일 nohup 백그라운드 스크립트 안에서 기존 망 정리 → 스캔 → 새 망 연결을 순차 실행한다.
        const innerSteps: string[] = ['sleep 0.4'];
        const idsToForget = saved.filter((n) => (lockWifi ? true : n.ssid === primary.ssid)).map((n) => n.id);
        for (const id of idsToForget) {
          innerSteps.push(`cmd wifi forget-network ${id} >/dev/null 2>&1 || true`);
        }
        innerSteps.push('cmd wifi start-scan >/dev/null 2>&1 || true', 'sleep 0.6');
        innerSteps.push(`${primaryAdd} >/dev/null 2>&1 || true`);
        if (primaryAddAlt) innerSteps.push(`${primaryAddAlt} >/dev/null 2>&1 || true`);
        innerSteps.push(wpa3Fallback ? `${primaryConnect} || ${wpa3Fallback}` : primaryConnect);

        const bgSwitch = `nohup sh -c ${shQuote(innerSteps.join('; '))} >/dev/null 2>&1 &`;
        await runAdb(adb, ['-s', targetId, 'shell', bgSwitch], 6_000);
        log(`[wifi-preset] switching ${alias} via WIFI_ADB → '${primary.ssid}' (lockWifi=${lockWifi})`);
        return {
          serial,
          alias,
          transport,
          targetId,
          success: true,
          message: `'${primary.ssid}' 전환${lockWifi ? ' 및 고정' : ''} 명령 전송 완료 (무선 재접속 대기)`,
        };
      } catch (e) {
        return {
          serial,
          alias,
          transport,
          targetId,
          success: false,
          message: e instanceof Error ? e.message : String(e),
        };
      }
    }),
  );

  const succeeded = results.filter((r) => r.success).length;
  const failed = results.length - succeeded;
  const actionLabel =
    opts.mode === 'save_only'
      ? `Wi-Fi ${validWifis.length}개 사전 기억 (${succeeded}/${results.length}대 성공)`
      : `'${validWifis[0].ssid}' 일괄 전환 (${succeeded}/${results.length}대 성공)`;

  return {
    ok: failed === 0 && succeeded > 0,
    mode: opts.mode,
    total: results.length,
    succeeded,
    failed,
    results,
    message: actionLabel,
  };
}
