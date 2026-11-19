import fs from 'node:fs';

export interface DeviceCapabilities {
  kiosk: boolean;
  sdkIpc: boolean;
  mirror: boolean;
  wirelessAdb: boolean;
}

export interface DeviceProfile {
  /** 대문자 SNAKE_CASE 식별자 (^[A-Z0-9_]+$) */
  id: string;
  label: string;
  vendor: string;
  aliasPrefix: string;
  match?: {
    manufacturer?: string;
    model?: string;
  };
  protectedPrefixes: string[];
  capabilities: DeviceCapabilities;
  adbPort: number;
  verified: boolean;
  notes?: string;
}

export const COMMON_PROTECTED_PREFIXES = ['com.android.', 'android', 'com.questmdm.agent'];

const ID_PATTERN = /^[A-Z0-9_]+$/;

const GENERIC_PROFILE: DeviceProfile = {
  id: 'ANDROID',
  label: 'Android XR',
  vendor: 'Generic',
  aliasPrefix: 'Device',
  protectedPrefixes: [...COMMON_PROTECTED_PREFIXES],
  capabilities: { kiosk: true, sdkIpc: true, mirror: true, wirelessAdb: true },
  adbPort: 5555,
  verified: false,
};

const BUILTIN_PROFILES: DeviceProfile[] = [
  {
    id: 'QUEST',
    label: 'Meta Quest',
    vendor: 'Meta',
    aliasPrefix: 'Quest',
    match: { manufacturer: '^(oculus|meta)$' },
    protectedPrefixes: [...COMMON_PROTECTED_PREFIXES, 'com.oculus.', 'com.meta.'],
    capabilities: { kiosk: true, sdkIpc: true, mirror: true, wirelessAdb: true },
    adbPort: 5555,
    verified: true,
  },
  {
    id: 'XREAL_AURA',
    label: 'XREAL Aura',
    vendor: 'XREAL',
    aliasPrefix: 'Aura',
    match: { manufacturer: '^xreal$' },
    protectedPrefixes: [...COMMON_PROTECTED_PREFIXES, 'com.xreal.', 'com.google.android.'],
    capabilities: { kiosk: true, sdkIpc: true, mirror: true, wirelessAdb: true },
    adbPort: 5555,
    verified: false,
    notes: '실기 검증 전 초안 프로파일',
  },
];

/**
 * 다중 제품 프로파일 레지스트리.
 * - 내장 QUEST / XREAL_AURA + 선택적 외부 JSON(`data/device-profiles.json`) 병합.
 */
export class DeviceProfileRegistry {
  private readonly profiles = new Map<string, DeviceProfile>();

  constructor(
    jsonPath?: string,
    private readonly log: (msg: string) => void = () => undefined,
  ) {
    for (const p of BUILTIN_PROFILES) {
      this.profiles.set(p.id, {
        ...p,
        protectedPrefixes: [...p.protectedPrefixes],
        capabilities: { ...p.capabilities },
      });
    }
    if (jsonPath) this.loadOverrides(jsonPath);
  }

  list(): DeviceProfile[] {
    return [...this.profiles.values()];
  }

  get(id?: string): DeviceProfile {
    if (!id) return this.profiles.get('QUEST')!;
    const hit = this.profiles.get(id);
    if (hit) return hit;
    if (id === 'ANDROID') return GENERIC_PROFILE;
    return { ...GENERIC_PROFILE, id, label: id };
  }

  /**
   * 1) 명시적 deviceType 우선
   * 2) 등록 순서대로 match.manufacturer / match.model 정규식 일치
   * 3) 매칭 실패 + manufacturer 존재 → deviceType ?? 'ANDROID'
   * 4) 정보 전혀 없음 → 'QUEST' (구버전 Agent 하위 호환)
   */
  detect(info: { deviceType?: string; manufacturer?: string; model?: string }): string {
    if (info.deviceType && this.profiles.has(info.deviceType)) {
      return info.deviceType;
    }

    const maker = info.manufacturer?.trim();
    const model = info.model?.trim();

    for (const p of this.profiles.values()) {
      if (!p.match) continue;
      if (p.match.manufacturer && (!maker || !new RegExp(p.match.manufacturer, 'i').test(maker))) {
        continue;
      }
      if (p.match.model && (!model || !new RegExp(p.match.model, 'i').test(model))) {
        continue;
      }
      if (p.match.manufacturer || p.match.model) {
        return p.id;
      }
    }

    if (maker) {
      return info.deviceType ?? 'ANDROID';
    }
    return 'QUEST';
  }

  private loadOverrides(jsonPath: string): void {
    if (!fs.existsSync(jsonPath)) return;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } catch (e) {
      this.log(`[profiles] failed to parse ${jsonPath}: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!Array.isArray(raw)) {
      this.log(`[profiles] ${jsonPath} must be a JSON array`);
      return;
    }

    for (const item of raw) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id : '';
      if (!ID_PATTERN.test(id)) {
        this.log(`[profiles] ignored invalid profile id: ${String(obj.id)}`);
        continue;
      }

      const base = this.profiles.get(id) ?? {
        ...GENERIC_PROFILE,
        id,
        label: id,
        protectedPrefixes: [...GENERIC_PROFILE.protectedPrefixes],
        capabilities: { ...GENERIC_PROFILE.capabilities },
      };

      const capsInput =
        typeof obj.capabilities === 'object' && obj.capabilities !== null
          ? (obj.capabilities as Partial<DeviceCapabilities>)
          : undefined;

      const merged: DeviceProfile = {
        ...base,
        ...(typeof obj.label === 'string' ? { label: obj.label } : {}),
        ...(typeof obj.vendor === 'string' ? { vendor: obj.vendor } : {}),
        ...(typeof obj.aliasPrefix === 'string' ? { aliasPrefix: obj.aliasPrefix } : {}),
        ...(typeof obj.match === 'object' && obj.match !== null
          ? { match: obj.match as DeviceProfile['match'] }
          : {}),
        ...(Array.isArray(obj.protectedPrefixes)
          ? { protectedPrefixes: obj.protectedPrefixes.filter((v): v is string => typeof v === 'string') }
          : {}),
        capabilities: {
          ...base.capabilities,
          ...(capsInput ?? {}),
        },
        ...(typeof obj.adbPort === 'number' ? { adbPort: obj.adbPort } : {}),
        ...(typeof obj.verified === 'boolean' ? { verified: obj.verified } : {}),
        ...(typeof obj.notes === 'string' ? { notes: obj.notes } : {}),
      };
      this.profiles.set(id, merged);
    }
  }
}
