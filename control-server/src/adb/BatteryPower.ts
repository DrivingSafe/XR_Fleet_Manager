export type ChargeSource = 'AC' | 'USB' | 'WIRELESS';

export interface ParsedBatteryPower {
  chargeWatts?: number;
  chargeMaxWatts?: number;
  chargeSource?: ChargeSource;
}

export const BATTERY_POWER_SHELL =
  'dumpsys battery 2>/dev/null; ' +
  'echo "---SYSFS_CURR---"; cat /sys/class/power_supply/battery/current_now 2>/dev/null || true; ' +
  'echo "---SYSFS_VOLT---"; cat /sys/class/power_supply/battery/voltage_now 2>/dev/null || true';

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Android `dumpsys battery` + `/sys/class/power_supply/battery/*` 출력에서
 * 실시간 충전 전력(W), 협상 최대 전력(W), 충전 전원 종류(AC/USB/WIRELESS)를 파싱한다.
 */
export function parseAdbBatteryPower(raw: string): ParsedBatteryPower {
  const out: ParsedBatteryPower = {};

  if (/^\s*AC powered:\s*true\s*$/im.test(raw)) out.chargeSource = 'AC';
  else if (/^\s*USB powered:\s*true\s*$/im.test(raw)) out.chargeSource = 'USB';
  else if (/^\s*Wireless powered:\s*true\s*$/im.test(raw)) out.chargeSource = 'WIRELESS';

  const maxCurrMatch = raw.match(/^\s*Max charging current:\s*(\d+)\s*$/im);
  const maxVoltMatch = raw.match(/^\s*Max charging voltage:\s*(\d+)\s*$/im);
  if (maxCurrMatch && maxVoltMatch) {
    const rawCurr = Number(maxCurrMatch[1]);
    const rawVolt = Number(maxVoltMatch[1]);
    // Android dumpsys battery 는 대개 µA / µV 단위이지만 일부 커널은 mA / mV 를 보고한다
    const currA = rawCurr >= 50_000 ? rawCurr / 1_000_000 : rawCurr / 1_000;
    const voltV = rawVolt >= 100_000 ? rawVolt / 1_000_000 : rawVolt / 1_000;
    const maxW = round1(currA * voltV);
    if (Number.isFinite(maxW) && maxW >= 0.5 && maxW <= 100) {
      out.chargeMaxWatts = maxW;
    }
  }

  const sysfsCurrBlock = raw.split('---SYSFS_CURR---')[1]?.split('---SYSFS_VOLT---')[0] ?? '';
  const sysfsVoltBlock = raw.split('---SYSFS_VOLT---')[1] ?? '';

  const currLineMatch =
    sysfsCurrBlock.match(/(-?\d+)/) ?? raw.match(/^\s*current now:\s*(-?\d+)\s*$/im);
  const voltSysfsMatch = sysfsVoltBlock.match(/(\d+)/);
  const voltDumpsysMatch = raw.match(/^\s*voltage:\s*(\d+)\s*$/im);

  let voltV: number | undefined;
  if (voltSysfsMatch) {
    const v = Number(voltSysfsMatch[1]);
    voltV = v >= 100_000 ? v / 1_000_000 : v / 1_000;
  } else if (voltDumpsysMatch) {
    const v = Number(voltDumpsysMatch[1]);
    voltV = v >= 100_000 ? v / 1_000_000 : v / 1_000;
  }

  if (currLineMatch && voltV && Number.isFinite(voltV) && voltV >= 2.5 && voltV <= 25) {
    const rawC = Math.abs(Number(currLineMatch[1]));
    // 10mA(10_000 µA) 이상 기준: Android power_supply current_now 는 표준 µA
    const currA = rawC >= 10_000 ? rawC / 1_000_000 : rawC / 1_000;
    const watts = round1(currA * voltV);
    if (Number.isFinite(watts) && watts >= 0.2 && watts <= 65) {
      out.chargeWatts = watts;
    }
  }

  return out;
}
