import type { DeviceSnapshot } from '@protocol';

export interface ProfileInfo {
  id: string;
  label: string;
  vendor: string;
  verified: boolean;
  capabilities: {
    kiosk: boolean;
    sdkIpc: boolean;
    mirror: boolean;
    wirelessAdb: boolean;
  };
}

export interface DeviceGroup {
  id: string;
  label: string;
  verified: boolean;
  devices: DeviceSnapshot[];
}

export function groupDevices(devices: DeviceSnapshot[], profiles: ProfileInfo[]): DeviceGroup[] {
  if (devices.length === 0) return [];
  const profileMap = new Map(profiles.map((p) => [p.id, p]));
  const types = new Set(devices.map((d) => d.deviceType || 'QUEST'));
  if (types.size <= 1) {
    const onlyType = [...types][0];
    const p = profileMap.get(onlyType);
    return [
      {
        id: 'ALL',
        label: '전체 기기',
        verified: p ? p.verified : true,
        devices,
      },
    ];
  }

  const buckets = new Map<string, DeviceSnapshot[]>();
  for (const d of devices) {
    const t = d.deviceType || 'QUEST';
    const arr = buckets.get(t);
    if (arr) arr.push(d);
    else buckets.set(t, [d]);
  }

  return [...buckets.entries()].map(([id, list]) => {
    const p = profileMap.get(id);
    return {
      id,
      label: p?.label ?? id,
      verified: p?.verified ?? false,
      devices: list,
    };
  });
}
