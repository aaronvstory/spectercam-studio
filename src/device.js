'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFile } = require('child_process');

const IPHONE_MODELS = {
  'iPhone10,1': 'iPhone 8',
  'iPhone10,2': 'iPhone 8 Plus',
  'iPhone10,3': 'iPhone X',
  'iPhone10,4': 'iPhone 8',
  'iPhone10,5': 'iPhone 8 Plus',
  'iPhone10,6': 'iPhone X',
  'iPhone11,2': 'iPhone XS',
  'iPhone11,4': 'iPhone XS Max',
  'iPhone11,6': 'iPhone XS Max',
  'iPhone11,8': 'iPhone XR',
  'iPhone12,1': 'iPhone 11',
  'iPhone12,3': 'iPhone 11 Pro',
  'iPhone12,5': 'iPhone 11 Pro Max',
  'iPhone12,8': 'iPhone SE (2nd gen)',
  'iPhone13,1': 'iPhone 12 mini',
  'iPhone13,2': 'iPhone 12',
  'iPhone13,3': 'iPhone 12 Pro',
  'iPhone13,4': 'iPhone 12 Pro Max',
  'iPhone14,2': 'iPhone 13 Pro',
  'iPhone14,3': 'iPhone 13 Pro Max',
  'iPhone14,4': 'iPhone 13 mini',
  'iPhone14,5': 'iPhone 13',
  'iPhone14,6': 'iPhone SE (3rd gen)',
  'iPhone14,7': 'iPhone 14',
  'iPhone14,8': 'iPhone 14 Plus',
  'iPhone15,2': 'iPhone 14 Pro',
  'iPhone15,3': 'iPhone 14 Pro Max',
  'iPhone15,4': 'iPhone 15',
  'iPhone15,5': 'iPhone 15 Plus',
  'iPhone16,1': 'iPhone 15 Pro',
  'iPhone16,2': 'iPhone 15 Pro Max',
};

function friendlyModel(hwMachine) {
  const m = String(hwMachine || '').trim();
  if (!m) return 'iPhone';
  return IPHONE_MODELS[m] || m;
}

function expandHome(p) {
  if (!p) return p;
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

// Pure-JS Mach-O 64-bit __TEXT,__text section SHA-256 (works identically on macOS and Windows with no otool)
function machoTextSha256(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  if (buf.length < 32) return crypto.createHash('sha256').update(buf).digest('hex');
  let slice = buf;
  const magic = buf.readUInt32BE(0);
  // Fat Mach-O (0xCAFEBABE): pick first arm64/arm64e slice
  if (magic === 0xcafebabe && buf.length >= 28) {
    const nfat = buf.readUInt32BE(4);
    for (let i = 0; i < Math.min(nfat, 8); i++) {
      const base = 8 + i * 20;
      if (base + 20 > buf.length) break;
      const cputype = buf.readInt32BE(base);
      const offset = buf.readUInt32BE(base + 8);
      const size = buf.readUInt32BE(base + 12);
      if (cputype === 0x0100000c && offset + size <= buf.length) {
        slice = buf.subarray(offset, offset + size);
        break;
      }
    }
  }
  if (slice.length < 32 || slice.readUInt32LE(0) !== 0xfeedfacf) {
    return crypto.createHash('sha256').update(slice).digest('hex');
  }
  const ncmds = slice.readUInt32LE(16);
  let off = 32;
  for (let i = 0; i < ncmds && off + 8 <= slice.length; i++) {
    const cmd = slice.readUInt32LE(off);
    const cmdsize = slice.readUInt32LE(off + 4);
    if (cmdsize < 8 || off + cmdsize > slice.length) break;
    if (cmd === 0x19 && cmdsize >= 72) { // LC_SEGMENT_64
      const segname = slice.subarray(off + 8, off + 24).toString('ascii').replace(/\0.*$/, '');
      if (segname === '__TEXT') {
        const nsects = slice.readUInt32LE(off + 64);
        let soff = off + 72;
        for (let s = 0; s < nsects && soff + 80 <= off + cmdsize; s++) {
          const sectname = slice.subarray(soff, soff + 16).toString('ascii').replace(/\0.*$/, '');
          if (sectname === '__text') {
            const size = Number(slice.readBigUInt64LE(soff + 40));
            const foff = slice.readUInt32LE(soff + 48);
            if (foff + size <= slice.length) {
              return crypto.createHash('sha256').update(slice.subarray(foff, foff + size)).digest('hex');
            }
          }
          soff += 80;
        }
      }
    }
    off += cmdsize;
  }
  return crypto.createHash('sha256').update(slice).digest('hex');
}

function parseTarget(raw) {
  const s = String(raw || '').trim();
  if (!s) return { user: 'root', host: '', port: null, error: 'Empty target' };

  let user = 'root';
  let rest = s;
  const atIdx = rest.lastIndexOf('@');
  if (atIdx >= 0) {
    const u = rest.slice(0, atIdx).trim();
    if (!u || /\s/.test(u)) return { user: 'root', host: '', port: null, error: `Invalid SSH user in target: ${s}` };
    user = u;
    rest = rest.slice(atIdx + 1).trim();
  }
  if (!rest || /\s/.test(rest)) return { user, host: '', port: null, error: `Invalid SSH host in target: ${s}` };

  if (rest.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(.*))?$/.exec(rest);
    if (!m || !m[1]) return { user, host: '', port: null, error: `Malformed bracketed host: ${s}` };
    if (m[2] === undefined) return { user, host: m[1], port: null, error: null };
    if (!/^\d+$/.test(m[2])) return { user, host: '', port: null, error: `Invalid port in target: ${s}` };
    const n = Number(m[2]);
    if (n < 1 || n > 65535) return { user, host: '', port: null, error: `Port out of range (1-65535): ${m[2]}` };
    return { user, host: m[1], port: String(n), error: null };
  }

  const firstColon = rest.indexOf(':');
  const lastColon = rest.lastIndexOf(':');
  if (firstColon !== lastColon) {
    return { user, host: rest, port: null, error: null };
  }
  if (firstColon >= 0) {
    const host = rest.slice(0, firstColon);
    const portStr = rest.slice(firstColon + 1);
    if (!host) return { user, host: '', port: null, error: `Missing host in target: ${s}` };
    if (!/^\d+$/.test(portStr)) return { user, host: '', port: null, error: `Invalid port in target: ${s}` };
    const n = Number(portStr);
    if (n < 1 || n > 65535) return { user, host: '', port: null, error: `Port out of range (1-65535): ${portStr}` };
    return { user, host, port: String(n), error: null };
  }

  return { user, host: rest, port: null, error: null };
}

function sshArgs(ip, keyPath, extra = []) {
  const args = [
    '-o', 'ConnectTimeout=8',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
  ];
  const k = expandHome(keyPath);
  if (k && fs.existsSync(k)) {
    args.push('-i', k, '-o', 'IdentitiesOnly=yes');
  }
  return [...args, ...extra];
}

function buildSshArgs(ip, keyPath, remoteCmd) {
  const parsed = parseTarget(ip);
  if (parsed.error || !parsed.host) return { args: null, error: parsed.error || 'Empty target' };
  const extra = parsed.port ? ['-p', parsed.port] : [];
  return { args: [...sshArgs(parsed.host, keyPath, extra), '--', `${parsed.user}@${parsed.host}`, remoteCmd], error: null };
}

function buildScpArgs(ip, keyPath, remotePath, localPath) {
  const parsed = parseTarget(ip);
  if (parsed.error || !parsed.host) return { args: null, error: parsed.error || 'Empty target' };
  const extra = parsed.port ? ['-P', parsed.port] : [];
  const scpHost = parsed.host.includes(':') ? `[${parsed.host}]` : parsed.host;
  return { args: [...sshArgs(parsed.host, keyPath, extra), `${parsed.user}@${scpHost}:${remotePath}`, localPath], error: null };
}

function buildProbeCommand() {
  return [
    'HW=$(sysctl -n hw.machine 2>/dev/null || uname -m 2>/dev/null || echo "")',
    'echo "HW=$HW"',
    "VER=$(dpkg-query -W -f='${Version}\\n' com.spectercam.vcam.ios18 2>/dev/null || cat /var/jb/usr/share/specter-vcam/version 2>/dev/null || echo unknown)",
    'echo "VER=$VER"',
    'RDIR=/var/jb/tmp',
    'if [ -f /var/jb/tmp/vcam_ring_path ]; then RP=$(cat /var/jb/tmp/vcam_ring_path 2>/dev/null | head -1); if [ -n "$RP" ] && [ -d "$(dirname "$RP")" ]; then RDIR=$(dirname "$RP"); fi; fi',
    'for k in poolguard coltag lowlat grain mirror phys_flicker phys_aeawb phys_vignette phys_focus phys_shutter; do',
    '  F1="/var/jb/tmp/.spcam_$k"; F2="$RDIR/.spcam_$k"; P=""',
    '  if [ -f "$F1" ] && [ -f "$F2" ] && [ "$F2" != "$F1" ]; then',
    '    if [ "$F2" -nt "$F1" ]; then P="$F2"; else P="$F1"; fi',
    '  elif [ -f "$F1" ]; then P="$F1"',
    '  elif [ -f "$F2" ]; then P="$F2"',
    '  fi',
    '  V=""; [ -n "$P" ] && V=$(cat "$P" 2>/dev/null | head -c 4)',
    '  echo "T_$k=${V:-def}"',
    'done',
    'SRC_MODE=""; SRC_PATH=""',
    'if [ -f /var/jb/tmp/.spcam_active_src ]; then',
    '  SRC_MODE=$(grep "^mode=" /var/jb/tmp/.spcam_active_src 2>/dev/null | head -1 | cut -d= -f2-)',
    '  SRC_PATH=$(grep "^path=" /var/jb/tmp/.spcam_active_src 2>/dev/null | head -1 | cut -d= -f2-)',
    'fi',
    'if [ -z "$SRC_MODE" ] || [ -z "$SRC_PATH" ]; then',
    '  if [ -f "$RDIR/spcam_media/vid_active" ] && [ -f "$RDIR/spcam_media/video" ]; then',
    '    VEXT=$(awk \'{print $1}\' "$RDIR/spcam_media/video" 2>/dev/null | head -1)',
    '    if [ -n "$VEXT" ] && [ -f "$RDIR/spcam_media/current.$VEXT" ]; then SRC_MODE="video"; SRC_PATH="$RDIR/spcam_media/current.$VEXT"; fi',
    '  fi',
    '  if [ -z "$SRC_MODE" ]; then',
    '    SFLAG=$(cat "$RDIR/spcam_source" 2>/dev/null | head -c 8)',
    '    case "$SFLAG" in',
    '      f*|F*)',
    '        for ext in jpg jpeg png heic webp bmp; do',
    '          if [ -f "$RDIR/spcam_media/current.$ext" ]; then SRC_MODE="photo"; SRC_PATH="$RDIR/spcam_media/current.$ext"; break; fi',
    '        done ;;',
    '      r*|R*)',
    '        SRC_MODE="rtmp"; SRC_PATH="rtmp://live" ;;',
    '    esac',
    '  fi',
    'fi',
    'SRC_MODE=${SRC_MODE:-idle}; SRC_PATH=${SRC_PATH:-none}',
    'echo "SRC_MODE=$SRC_MODE"',
    'echo "SRC_PATH=$SRC_PATH"',
    'if [ -f "$SRC_PATH" ]; then',
    '  echo "CLIP_NAME=$(basename "$SRC_PATH")"',
    '  SSHA1=$(sha1sum "$SRC_PATH" 2>/dev/null | awk \'{print $1}\' || shasum -a 1 "$SRC_PATH" 2>/dev/null | awk \'{print $1}\' || openssl sha1 -r "$SRC_PATH" 2>/dev/null | awk \'{print $1}\' || echo unknown)',
    '  echo "SRC_SHA1=$SSHA1"',
    'elif [ "$SRC_MODE" = "rtmp" ]; then',
    '  echo "CLIP_NAME=rtmp://live"',
    '  echo "SRC_SHA1=live"',
    'else',
    '  echo "CLIP_NAME=none"',
    '  echo "SRC_SHA1=none"',
    'fi',
    'PS=$(ps ax -o comm= 2>/dev/null || echo "")',
    'echo "SVC_RTMPD=$(echo "$PS" | grep -qi rtmpd && echo up || echo down)"',
    'echo "SVC_BUBBLE=$(echo "$PS" | grep -qiE "specter.*bubble|spcam.*bubble|SpecterCam" && echo up || echo idle)"',
    'if [ -f /var/jb/tmp/spcam_s1_dump.bin ]; then echo "DUMP_SIZE=$(wc -c < /var/jb/tmp/spcam_s1_dump.bin 2>/dev/null | tr -d " ")"; else echo "DUMP_SIZE=0"; fi',
  ].join('\n');
}

function parseProbeOutput(info, stdout) {
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq), v = line.slice(eq + 1).trim();
    if (k === 'HW') {
      info.hw_machine = v;
      info.device_model = friendlyModel(v);
    } else if (k === 'VER') info.build_ver = v;
    else if (k.startsWith('T_')) info[k.slice(2)] = v;
    else if (k === 'SRC_MODE') info.source_mode = v || 'idle';
    else if (k === 'SRC_PATH') info.source_path = v || 'none';
    else if (k === 'SRC_SHA1') {
      info.source_sha1 = v || 'none';
      info.clip_sha8 = (v && v !== 'unknown' && v !== 'none' && v !== 'live') ? v.slice(0, 8) : (v || 'none');
    } else if (k === 'CLIP_NAME') info.clip_name = v;
    else if (k === 'CLIP_SHA') {
      if (!info.source_sha1 || info.source_sha1 === 'none') info.source_sha1 = v;
      info.clip_sha8 = v !== 'unknown' ? v.slice(0, 8) : 'unknown';
    } else if (k === 'SVC_RTMPD') info.svc_rtmpd = v;
    else if (k === 'SVC_BUBBLE') info.svc_bubble = v;
    else if (k === 'DUMP_SIZE') info.dev_dump_bytes = Number(v) || 0;
  }
}

function emptyProbeInfo(ip) {
  return {
    online: false,
    ip: ip || '',
    hw_machine: '',
    device_model: 'iPhone',
    build_ver: 'unknown',
    engine_text_sha8: 'unknown',
    engine_mode: 'offline',
    poolguard: '-', coltag: '-', lowlat: '-', grain: '-', mirror: '-',
    phys_flicker: '-', phys_aeawb: '-', phys_vignette: '-', phys_focus: '-', phys_shutter: '-',
    source_mode: 'unknown', source_path: 'none', source_sha1: 'none',
    clip_name: 'none', clip_sha8: 'none',
    svc_rtmpd: 'unknown',
    svc_bubble: 'unknown',
    dev_dump_bytes: 0,
    has_dumper: false,
    error: null,
  };
}

function inspectDylibFile(info, tmpDy) {
  if (fs.existsSync(tmpDy) && fs.statSync(tmpDy).size > 0) {
    const buf = fs.readFileSync(tmpDy);
    const sha = machoTextSha256(buf);
    if (sha) info.engine_text_sha8 = sha.slice(0, 8);
    const hasDump = buf.includes(Buffer.from('spcam_s1_dump.bin', 'ascii'));
    const isDev = buf.includes(Buffer.from('DATAOUT-render', 'ascii'))
      || buf.includes(Buffer.from('spectercam_diag.log', 'ascii'));
    info.has_dumper = hasDump;
    info.engine_mode = isDev ? 'DEV' : 'KEYED';
  }
}

function sshExec(ip, keyPath, remoteCmd, timeoutMs = 15000) {
  const built = buildSshArgs(ip, keyPath, remoteCmd);
  if (built.error) return { rc: -1, stdout: '', stderr: '', error: built.error };
  const bin = process.platform === 'win32' ? 'ssh.exe' : 'ssh';
  const r = spawnSync(bin, built.args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return {
    rc: r.status === null ? -1 : r.status,
    stdout: (r.stdout || '').trim(),
    stderr: (r.stderr || '').trim(),
    error: r.error ? r.error.message : null,
  };
}

function sshExecAsync(ip, keyPath, remoteCmd, timeoutMs = 15000) {
  const built = buildSshArgs(ip, keyPath, remoteCmd);
  if (built.error) return Promise.resolve({ rc: -1, stdout: '', stderr: '', error: built.error });
  const bin = process.platform === 'win32' ? 'ssh.exe' : 'ssh';
  return new Promise((resolve) => {
    execFile(bin, built.args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      resolve({
        rc: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
        error: err ? (String(stderr || '').trim() || err.message) : null,
      });
    });
  });
}

function scpPull(ip, keyPath, remotePath, localPath, timeoutMs = 25000) {
  const built = buildScpArgs(ip, keyPath, remotePath, localPath);
  if (built.error) return { rc: -1, stderr: '', error: built.error };
  const bin = process.platform === 'win32' ? 'scp.exe' : 'scp';
  const r = spawnSync(bin, built.args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return {
    rc: r.status === null ? -1 : r.status,
    stderr: (r.stderr || '').trim(),
    error: r.error ? r.error.message : null,
  };
}

function scpPullAsync(ip, keyPath, remotePath, localPath, timeoutMs = 25000) {
  const built = buildScpArgs(ip, keyPath, remotePath, localPath);
  if (built.error) return Promise.resolve({ rc: -1, stderr: '', error: built.error });
  const bin = process.platform === 'win32' ? 'scp.exe' : 'scp';
  return new Promise((resolve) => {
    execFile(bin, built.args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    }, (err, _stdout, stderr) => {
      resolve({
        rc: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stderr: String(stderr || '').trim(),
        error: err ? (String(stderr || '').trim() || err.message) : null,
      });
    });
  });
}

function humanizeSshError(raw, ip, keyPath) {
  const s = String(raw || '');
  const k = expandHome(keyPath);
  if (keyPath && k && !fs.existsSync(k)) {
    return `SSH key file not found at ${keyPath}. Click Browse to pick your key.`;
  }
  if (/permission denied/i.test(s)) {
    return `SSH key rejected by ${ip}. Check that you selected the right SSH private key.`;
  }
  if (/timed out|operation timed out/i.test(s)) {
    return `Timed out reaching ${ip}. Confirm the phone is awake and on the same Wi-Fi network.`;
  }
  if (/connection refused/i.test(s)) {
    return `SSH refused on ${ip}. Make sure OpenSSH is running on the jailbroken iPhone.`;
  }
  if (/could not resolve|no route to host|unreachable/i.test(s)) {
    return `Cannot reach ${ip}. Check the IP address and Wi-Fi connection.`;
  }
  return s || `SSH connection to ${ip} failed.`;
}

function probeDevice(ip, keyPath) {
  const info = emptyProbeInfo(ip);
  if (!ip) { info.error = 'No device IP set'; return info; }

  const res = sshExec(ip, keyPath, buildProbeCommand());
  if (res.rc !== 0) {
    info.error = humanizeSshError(res.error || res.stderr || `SSH exited ${res.rc}`, ip, keyPath);
    return info;
  }
  info.online = true;
  parseProbeOutput(info, res.stdout);

  const tmpDy = path.join(os.tmpdir(), `spcam_dy_${process.pid}_${Date.now()}.dylib`);
  try {
    const pull = scpPull(ip, keyPath, '/var/jb/usr/lib/TweakInject/specter_preview_swap.dylib', tmpDy);
    if (pull.rc === 0) inspectDylibFile(info, tmpDy);
  } finally {
    try { if (fs.existsSync(tmpDy)) fs.unlinkSync(tmpDy); } catch (_) {}
  }
  return info;
}

async function probeDeviceAsync(ip, keyPath) {
  const info = emptyProbeInfo(ip);
  if (!ip) { info.error = 'No device IP set'; return info; }

  const res = await sshExecAsync(ip, keyPath, buildProbeCommand());
  if (res.rc !== 0) {
    info.error = humanizeSshError(res.error || res.stderr || `SSH exited ${res.rc}`, ip, keyPath);
    return info;
  }
  info.online = true;
  parseProbeOutput(info, res.stdout);

  const tmpDy = path.join(os.tmpdir(), `spcam_dy_${process.pid}_${Date.now()}.dylib`);
  try {
    const pull = await scpPullAsync(ip, keyPath, '/var/jb/usr/lib/TweakInject/specter_preview_swap.dylib', tmpDy);
    if (pull.rc === 0) inspectDylibFile(info, tmpDy);
  } finally {
    try { if (fs.existsSync(tmpDy)) fs.unlinkSync(tmpDy); } catch (_) {}
  }
  return info;
}

function armDump(ip, keyPath, frames = 155) {
  const n = Math.max(1, Math.min(360, Number(frames) || 155));
  const info = probeDevice(ip, keyPath);
  if (!info.online) return { ok: false, message: info.error || 'Device unreachable' };
  if (!info.has_dumper) {
    return { ok: false, message: 'Installed SpecterCam build predates slot-1 dumper (upgrade to 2.9.40+ or DEV build). HAR and verdict logging still work.' };
  }
  const r = sshExec(ip, keyPath, `rm -f /var/jb/tmp/spcam_s1_dump.bin /var/jb/tmp/spcam_s1_dump.bin.tmp && echo ${n} > /var/jb/tmp/.spcam_dump_s1`);
  if (r.rc !== 0) return { ok: false, message: r.stderr || 'Failed to arm dump' };
  return { ok: true, message: `Armed ${n}-frame NV12 dump on ${info.device_model} (${ip}).` };
}

async function armDumpAsync(ip, keyPath, frames = 155, existingInfo = null) {
  const n = Math.max(1, Math.min(360, Number(frames) || 155));
  const info = existingInfo || await probeDeviceAsync(ip, keyPath);
  if (!info.online) return { ok: false, message: info.error || 'Device unreachable' };
  if (!info.has_dumper) {
    return { ok: false, message: 'Installed SpecterCam build predates slot-1 dumper (upgrade to 2.9.40+ or DEV build). HAR and verdict logging still work.' };
  }
  const r = await sshExecAsync(ip, keyPath, `rm -f /var/jb/tmp/spcam_s1_dump.bin /var/jb/tmp/spcam_s1_dump.bin.tmp && echo ${n} > /var/jb/tmp/.spcam_dump_s1`);
  if (r.rc !== 0) return { ok: false, message: r.stderr || 'Failed to arm dump' };
  return { ok: true, message: `Armed ${n}-frame NV12 dump on ${info.device_model} (${ip}).` };
}

// Wait briefly if the engine is finishing an atomic .tmp flush, then atomically pull /var/jb/tmp/spcam_s1_dump.bin.
async function pullSlot1DumpAsync(ip, keyPath, localPath, { waitMs = 2500 } = {}) {
  if (!ip) return { ok: false, size: 0, reason: 'no_ip' };
  const maxAttempts = 5;
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  let readyBytes = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const chk = await sshExecAsync(
      ip,
      keyPath,
      'SZ=0; TMP=0; [ -f /var/jb/tmp/spcam_s1_dump.bin ] && SZ=$(wc -c < /var/jb/tmp/spcam_s1_dump.bin 2>/dev/null | tr -d " "); [ -f /var/jb/tmp/spcam_s1_dump.bin.tmp ] && TMP=1; echo "$SZ $TMP"',
      8000
    );
    if (chk.rc !== 0) return { ok: false, size: 0, reason: chk.error || 'ssh_failed' };
    const [szStr, tmpStr] = (chk.stdout || '').trim().split(/\s+/);
    const sz = Number(szStr) || 0;
    const hasTmp = tmpStr === '1';
    if (sz > 1024 && !hasTmp) {
      readyBytes = sz;
      break;
    }
    if (!hasTmp && sz <= 1024) {
      break;
    }
    if (Date.now() >= deadline || attempt === maxAttempts - 1) {
      if (hasTmp) return { ok: false, size: 0, reason: 'flush_in_progress' };
      readyBytes = sz;
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (readyBytes <= 1024) {
    return { ok: false, size: 0, reason: 'empty_or_not_triggered' };
  }
  const partPath = `${localPath}.part_${process.pid}_${Date.now()}`;
  try {
    const pulled = await scpPullAsync(ip, keyPath, '/var/jb/tmp/spcam_s1_dump.bin', partPath, 30000);
    if (pulled.rc === 0 && fs.existsSync(partPath)) {
      let localSz = 0;
      try { localSz = fs.statSync(partPath).size; } catch (_) {}
      if (localSz > 1024) {
        fs.renameSync(partPath, localPath);
        return { ok: true, size: localSz, reason: 'pulled' };
      }
    }
    try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch (_) {}
    return { ok: false, size: 0, reason: pulled.error || pulled.stderr || 'scp_failed' };
  } catch (e) {
    try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch (_) {}
    return { ok: false, size: 0, reason: e.message || 'pull_error' };
  }
}

// Read-only pull of the active video clip on device (strictly restricted to expected iOS jailbreak/AppGroup spcam_media/current.<video> and <= maxBytes).
async function pullActiveVideoClipAsync(ip, keyPath, remotePath, localPath, { maxBytes = 64 * 1024 * 1024 } = {}) {
  if (!ip || !remotePath) return { ok: false, error: 'Missing device IP or remote clip path.' };
  const validPrefix = remotePath.startsWith('/var/jb/') || remotePath.startsWith('/private/var/mobile/Containers/Shared/AppGroup/');
  if (!validPrefix || !/^\/[A-Za-z0-9_./-]+\/spcam_media\/current\.(?:mp4|mov|webm|mkv|m4v)$/i.test(remotePath) || remotePath.includes('..')) {
    return { ok: false, error: 'Active source path is not a readable spcam_media video file.' };
  }
  const szRes = await sshExecAsync(ip, keyPath, `[ -f '${remotePath}' ] && [ ! -L '${remotePath}' ] && wc -c < '${remotePath}' 2>/dev/null | tr -d " "`, 8000);
  if (szRes.rc !== 0) return { ok: false, error: szRes.error || 'Could not inspect remote video clip.' };
  const sz = Number((szRes.stdout || '').trim()) || 0;
  if (sz <= 0) return { ok: false, error: 'Active remote video clip is empty or missing.' };
  if (sz > maxBytes) {
    const limMb = Math.round(maxBytes / 1048576);
    return { ok: false, error: `Active remote clip (${Math.round(sz / 1048576)} MB) exceeds ${limMb} MB pull limit.` };
  }
  const pulled = await scpPullAsync(ip, keyPath, remotePath, localPath, 45000);
  if (pulled.rc !== 0 || !fs.existsSync(localPath)) {
    return { ok: false, error: pulled.error || pulled.stderr || 'Failed to pull active video clip.' };
  }
  return { ok: true, size: sz, path: localPath };
}

const PHYSICS_KEYS = ['phys_flicker', 'phys_aeawb', 'phys_vignette', 'phys_focus', 'phys_shutter'];

function sanitizePhysicsLevels(raw) {
  const out = {};
  const isArr = Array.isArray(raw);
  const src = raw && typeof raw === 'object' ? raw : {};
  for (let i = 0; i < PHYSICS_KEYS.length; i++) {
    const k = PHYSICS_KEYS[i];
    const val = isArr ? raw[i] : src[k];
    if (typeof val === 'boolean') { out[k] = 0; continue; }
    const n = Math.round(Number(val));
    out[k] = Number.isFinite(n) ? Math.max(0, Math.min(3, n)) : 0;
  }
  return out;
}

const BOOLEAN_FLAG_KEYS = Object.freeze(['poolguard', 'coltag', 'lowlat', 'mirror']);

function sanitizeGrainLevel(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
  } else if (typeof raw !== 'number') {
    return null;
  }
  const n = Math.round(Number(raw));
  return Number.isFinite(n) ? Math.max(0, Math.min(3, n)) : null;
}

function sanitizeBooleanFlags(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const k of BOOLEAN_FLAG_KEYS) {
    if (raw[k] === undefined || raw[k] === null || raw[k] === '') continue;
    const v = raw[k];
    if (v === true || v === 1 || v === '1') out[k] = 1;
    else if (v === false || v === 0 || v === '0') out[k] = 0;
  }
  return out;
}

// Writes 1-byte '0'..'3' (or '0'..'1' for whitelisted boolean flags) reversible tmp tunables atomically
// (tmp + chmod 0666 + mv -f) to BOTH /var/jb/tmp/.spcam_* and validated $RDIR/.spcam_*
// (matching vcamswap.c read_tunable_dual last-writer-wins), with pre-write symlink checks and dual-path readback.
function buildApplyPhysicsCommand(rawLevels, opts = {}) {
  const lv = sanitizePhysicsLevels(rawLevels);
  const rawGrain = (opts && opts.grain !== undefined) ? opts.grain : (rawLevels && rawLevels.grain);
  const grain = sanitizeGrainLevel(rawGrain);
  const flags = sanitizeBooleanFlags(opts && opts.flags);
  const flagKeys = Object.keys(flags);
  const writeKeys = [...PHYSICS_KEYS, ...(grain !== null ? ['grain'] : []), ...flagKeys];
  const lines = [
    'set -e',
    'RDIR=/var/jb/tmp',
    'if [ -f /var/jb/tmp/vcam_ring_path ] && [ ! -L /var/jb/tmp/vcam_ring_path ]; then',
    '  RP=$(head -1 /var/jb/tmp/vcam_ring_path 2>/dev/null | tr -d "\\r\\n")',
    '  CAND=$(dirname "$RP" 2>/dev/null || echo "")',
    '  case "$CAND" in',
    '    *..*) CAND="" ;;',
    '    /var/jb/tmp|/var/jb/tmp/*|/private/var/mobile/Containers/Shared/AppGroup/*|/var/mobile/Containers/Shared/AppGroup/*)',
    '      if [ -d "$CAND" ] && [ ! -L "$CAND" ]; then RDIR="$CAND"; fi ;;',
    '  esac',
    'fi',
    'check_nolink() {',
    '  if [ -L "$1" ]; then echo "ERR_SYMLINK=$1" >&2; exit 2; fi',
    '}',
    'write_flag() {',
    '  F="$1"; V="$2"; T="$1.tmp.$$"',
    '  if [ -L "$F" ] || [ -L "$T" ]; then echo "ERR_SYMLINK=$F" >&2; exit 2; fi',
    '  printf \'%s\' "$V" > "$T"',
    '  chmod 0666 "$T"',
    '  if [ -L "$F" ]; then rm -f "$T"; echo "ERR_SYMLINK=$F" >&2; exit 2; fi',
    '  mv -f "$T" "$F"',
    '}',
    `for k in ${writeKeys.join(' ')}; do`,
    '  check_nolink "/var/jb/tmp/.spcam_$k"',
    '  if [ "$RDIR" != "/var/jb/tmp" ]; then check_nolink "$RDIR/.spcam_$k"; fi',
    'done',
  ];
  for (const k of PHYSICS_KEYS) {
    const v = String(lv[k]);
    lines.push(`write_flag "/var/jb/tmp/.spcam_${k}" "${v}"`);
    lines.push(`if [ "$RDIR" != "/var/jb/tmp" ]; then write_flag "$RDIR/.spcam_${k}" "${v}"; fi`);
  }
  if (grain !== null) {
    const gv = String(grain);
    lines.push(`write_flag "/var/jb/tmp/.spcam_grain" "${gv}"`);
    lines.push(`if [ "$RDIR" != "/var/jb/tmp" ]; then write_flag "$RDIR/.spcam_grain" "${gv}"; fi`);
  }
  for (const fk of flagKeys) {
    const fv = String(flags[fk]);
    lines.push(`write_flag "/var/jb/tmp/.spcam_${fk}" "${fv}"`);
    lines.push(`if [ "$RDIR" != "/var/jb/tmp" ]; then write_flag "$RDIR/.spcam_${fk}" "${fv}"; fi`);
  }
  lines.push('echo "APPLIED_RDIR_PATH=$RDIR"');
  lines.push(`for k in ${writeKeys.join(' ')}; do`);
  lines.push('  V=$(cat "/var/jb/tmp/.spcam_$k" 2>/dev/null | head -c 4)');
  lines.push('  echo "APPLIED_$k=${V:-err}"');
  lines.push('  if [ "$RDIR" != "/var/jb/tmp" ]; then');
  lines.push('    VR=$(cat "$RDIR/.spcam_$k" 2>/dev/null | head -c 4)');
  lines.push('    echo "APPLIED_RDIR_$k=${VR:-err}"');
  lines.push('  fi');
  lines.push('done');
  return { levels: lv, grain, flags, cmd: lines.join('\n') };
}

async function applyPhysicsLevelsAsync(ip, keyPath, rawLevels, opts = {}) {
  if (!ip) return { ok: false, error: 'No iPhone IP configured.' };
  const { levels, grain, flags, cmd } = buildApplyPhysicsCommand(rawLevels, opts);
  const res = await sshExecAsync(ip, keyPath, cmd, 12000);
  if (res.rc !== 0) {
    const detail = (res.stderr && res.stderr.includes('ERR_SYMLINK')) ? res.stderr
      : ((res.stdout && res.stdout.includes('ERR_SYMLINK')) ? res.stdout : (res.error || res.stderr || `SSH exited ${res.rc}`));
    return {
      ok: false,
      levels,
      grain,
      flags,
      error: humanizeSshError(detail, ip, keyPath),
    };
  }
  const readback = {};
  const readbackRdir = {};
  let rdirPath = '/var/jb/tmp';
  for (const line of String(res.stdout || '').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (k === 'APPLIED_RDIR_PATH') rdirPath = v;
    else if (k.startsWith('APPLIED_RDIR_')) readbackRdir[k.slice(13)] = v;
    else if (k.startsWith('APPLIED_')) readback[k.slice(8)] = v;
  }
  const mismatches = [];
  for (const k of PHYSICS_KEYS) {
    if (readback[k] !== String(levels[k])) {
      mismatches.push(`${k}: expected ${levels[k]}, got ${readback[k] || 'missing'}`);
    }
    if (rdirPath !== '/var/jb/tmp' && readbackRdir[k] !== String(levels[k])) {
      mismatches.push(`RDIR ${k}: expected ${levels[k]}, got ${readbackRdir[k] || 'missing'}`);
    }
  }
  if (grain !== null) {
    if (readback.grain !== String(grain)) {
      mismatches.push(`grain: expected ${grain}, got ${readback.grain || 'missing'}`);
    }
    if (rdirPath !== '/var/jb/tmp' && readbackRdir.grain !== String(grain)) {
      mismatches.push(`RDIR grain: expected ${grain}, got ${readbackRdir.grain || 'missing'}`);
    }
  }
  for (const fk of Object.keys(flags)) {
    if (readback[fk] !== String(flags[fk])) {
      mismatches.push(`${fk}: expected ${flags[fk]}, got ${readback[fk] || 'missing'}`);
    }
    if (rdirPath !== '/var/jb/tmp' && readbackRdir[fk] !== String(flags[fk])) {
      mismatches.push(`RDIR ${fk}: expected ${flags[fk]}, got ${readbackRdir[fk] || 'missing'}`);
    }
  }
  if (mismatches.length > 0) {
    return { ok: false, levels, grain, flags, readback, readbackRdir, error: `Readback mismatch: ${mismatches.join('; ')}` };
  }
  return { ok: true, levels, grain, flags, readback, readbackRdir };
}

module.exports = {
  PHYSICS_KEYS,
  sanitizePhysicsLevels,
  sanitizeGrainLevel,
  buildApplyPhysicsCommand,
  applyPhysicsLevelsAsync,
  machoTextSha256,
  parseTarget,
  buildSshArgs,
  buildScpArgs,
  buildProbeCommand,
  parseProbeOutput,
  emptyProbeInfo,
  inspectDylibFile,
  friendlyModel,
  probeDevice,
  probeDeviceAsync,
  armDump,
  armDumpAsync,
  pullSlot1DumpAsync,
  pullActiveVideoClipAsync,
  scpPull,
  scpPullAsync,
  expandHome,
};
