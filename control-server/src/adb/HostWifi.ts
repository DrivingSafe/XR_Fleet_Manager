import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type WifiSecurity = 'open' | 'wpa2' | 'wpa3';

export interface HostWifiInfo {
  ok: boolean;
  source: 'hotspot' | 'wifi' | 'none';
  ssid: string;
  password: string;
  security: WifiSecurity;
  enterprise?: boolean;
  message: string;
}

function decodeXml(s: string): string {
  return s
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

/**
 * 1순위: Windows 모바일 핫스팟이 켜져 있으면 핫스팟의 SSID / 비밀번호 반환
 * 2순위: 현재 PC가 연결된 Wi-Fi 공유기의 SSID / 비밀번호 반환 (netsh XML export로 한글/특수문자 깨짐 방지)
 */
export async function detectHostWifi(): Promise<HostWifiInfo> {
  if (process.platform !== 'win32') {
    return {
      ok: false,
      source: 'none',
      ssid: '',
      password: '',
      security: 'wpa2',
      message: 'Windows 환경에서만 PC Wi-Fi 자동 추출을 지원합니다. 직접 입력해 주세요.',
    };
  }

  // 1) Windows 모바일 핫스팟 활성 여부 먼저 확인
  try {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '[Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime] > $null',
      '[Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime] > $null',
      '$p = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()',
      'if (-not $p) { $p = [Windows.Networking.Connectivity.NetworkInformation]::GetConnectionProfiles() | Select-Object -First 1 }',
      'if ($p) {',
      '  $m = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($p)',
      "  if ($m -and $m.TetheringOperationalState.ToString() -eq 'On') {",
      '    $c = $m.GetCurrentAccessPointConfiguration()',
      "    @{ active = $true; ssid = $c.Ssid; password = $c.Passphrase } | ConvertTo-Json -Compress",
      '  }',
      '}',
    ].join('; ');

    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { timeout: 4_000, encoding: 'utf8' },
    );
    const trimmed = stdout.trim();
    if (trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed) as { active?: boolean; ssid?: string; password?: string };
      if (parsed.active && parsed.ssid) {
        return {
          ok: true,
          source: 'hotspot',
          ssid: parsed.ssid,
          password: parsed.password ?? '',
          security: parsed.password ? 'wpa2' : 'open',
          message: `PC 모바일 핫스팟 감지됨 (${parsed.ssid})`,
        };
      }
    }
  } catch {
    /* 핫스팟 미지원/비활성 시 일반 Wi-Fi 조회로 진행 */
  }

  // 2) 현재 연결된 일반 Wi-Fi 프로필 추출 (언어 무관 UTF-8 XML export)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'questmdm-wifi-'));
  try {
    const psWlan = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$out = netsh wlan show interfaces',
      '$prof = ($out | Select-String -Pattern "^\\s*(?:Profile|프로필)\\s*:\\s*(.+)$" | Select-Object -First 1)',
      'if ($prof) { $prof.Matches[0].Groups[1].Value.Trim() }',
    ].join('; ');

    const { stdout: profOut } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psWlan],
      { timeout: 4_000, encoding: 'utf8' },
    );
    const profileName = profOut.trim();
    if (!profileName) {
      return {
        ok: false,
        source: 'none',
        ssid: '',
        password: '',
        security: 'wpa2',
        message: 'PC가 유선 LAN만 사용 중이거나 Wi-Fi에 연결되어 있지 않습니다. 공유기 SSID/비밀번호를 직접 입력해 주세요.',
      };
    }

    await execFileAsync('netsh.exe', ['wlan', 'export', 'profile', `name=${profileName}`, `folder=${tmpDir}`, 'key=clear'], {
      timeout: 4_000,
    });

    const xmlFile = fs.readdirSync(tmpDir).find((f) => f.toLowerCase().endsWith('.xml'));
    if (!xmlFile) {
      return {
        ok: false,
        source: 'none',
        ssid: profileName,
        password: '',
        security: 'wpa2',
        message: `Wi-Fi 프로필(${profileName}) 정보를 읽지 못했습니다. 비밀번호를 직접 입력해 주세요.`,
      };
    }

    const xml = fs.readFileSync(path.join(tmpDir, xmlFile), 'utf8');
    const ssidMatch = xml.match(/<SSID>[\s\S]*?<name>([^<]+)<\/name>[\s\S]*?<\/SSID>/i);
    const authMatch = xml.match(/<authentication>([^<]+)<\/authentication>/i);
    const keyMatch = xml.match(/<keyMaterial>([^<]+)<\/keyMaterial>/i);

    const ssid = ssidMatch ? decodeXml(ssidMatch[1]) : profileName;
    const auth = (authMatch?.[1] ?? '').toUpperCase();
    const password = keyMatch ? decodeXml(keyMatch[1]) : '';

    if (auth === 'WPA2' || auth === 'WPA3' || auth === 'WPA') {
      // PSK가 없는 802.1X 사내 보안망
      return {
        ok: false,
        source: 'wifi',
        ssid,
        password: '',
        security: 'wpa2',
        enterprise: true,
        message: `현재 PC Wi-Fi(${ssid})는 사내 계정형 보안망(802.1X)입니다. PC에서 [모바일 핫스팟]을 켜거나 전용 공유기 Wi-Fi를 입력해 주세요.`,
      };
    }

    const security: WifiSecurity = auth === 'OPEN' ? 'open' : auth.includes('WPA3') ? 'wpa3' : 'wpa2';
    return {
      ok: true,
      source: 'wifi',
      ssid,
      password,
      security,
      message: `현재 PC Wi-Fi 감지됨 (${ssid})`,
    };
  } catch {
    return {
      ok: false,
      source: 'none',
      ssid: '',
      password: '',
      security: 'wpa2',
      message: 'PC Wi-Fi 정보를 자동으로 읽지 못했습니다. SSID와 비밀번호를 직접 입력해 주세요.',
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
