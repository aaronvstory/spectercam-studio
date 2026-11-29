'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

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

  // Bracketed IPv6: [::1] or [::1]:2222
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
  // Bare IPv6 (multiple colons, no port)
  if (firstColon !== lastColon) {
    return { user, host: rest, port: null, error: null };
  }
  // Single colon: host:port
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
  const args = ['-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new'];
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
  return { args: [...sshArgs(parsed.host, keyPath, extra), `${parsed.user}@${parsed.host}`, remoteCmd], error: null };
}

function buildScpArgs(ip, keyPath, remotePath, localPath) {
  const parsed = parseTarget(ip);
  if (parsed.error || !parsed.host) return { args: null, error: parsed.error || 'Empty target' };
  const extra = parsed.port ? ['-P', parsed.port] : [];
  const scpHost = parsed.host.includes(':') ? `[${parsed.host}]` : parsed.host;
  return { args: [...sshArgs(parsed.host, keyPath, extra), `${parsed.user}@${scpHost}:${remotePath}`, localPath], error: null };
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

function probeDevice(ip, keyPath) {
  const info = {
    online: false,
    ip,
    build_ver: 'unknown',
    engine_text_sha8: 'unknown',
    engine_mode: 'offline',
    poolguard: '-', coltag: '-', lowlat: '-', grain: '-', mirror: '-',
    clip_name: 'none', clip_sha8: 'none',
    has_dumper: false,
    error: null,
  };
  if (!ip) { info.error = 'No device IP set'; return info; }

  const remote = [
    "VER=$(dpkg-query -W -f='${Version}\\n' com.spectercam.vcam.ios18 2>/dev/null || echo unknown)",
    'echo "VER=$VER"',
    'for k in poolguard coltag lowlat grain mirror; do V=$(cat /var/jb/tmp/.spcam_$k 2>/dev/null | head -c 4); echo "T_$k=${V:-def}"; done',
    "CUR=$(ls -t /var/jb/tmp/spcam_media/current.* 2>/dev/null | grep -v '\\.bak' | head -1)",
    'if [ -n "$CUR" ]; then echo "CLIP_NAME=$(basename "$CUR")"; CSHA=$(sha256sum "$CUR" 2>/dev/null | awk \'{print $1}\' || shasum -a 256 "$CUR" 2>/dev/null | awk \'{print $1}\' || echo unknown); echo "CLIP_SHA=$CSHA"; fi',
  ].join('\n');

  const res = sshExec(ip, keyPath, remote);
  if (res.rc !== 0) {
    info.error = res.error || res.stderr || `SSH exited ${res.rc}`;
    return info;
  }
  info.online = true;
  for (const line of res.stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq), v = line.slice(eq + 1).trim();
    if (k === 'VER') info.build_ver = v;
    else if (k.startsWith('T_')) info[k.slice(2)] = v;
    else if (k === 'CLIP_NAME') info.clip_name = v;
    else if (k === 'CLIP_SHA') info.clip_sha8 = v !== 'unknown' ? v.slice(0, 8) : 'unknown';
  }

  const tmpDy = path.join(os.tmpdir(), `spcam_dy_${process.pid}_${Date.now()}.dylib`);
  try {
    const pull = scpPull(ip, keyPath, '/var/jb/usr/lib/TweakInject/specter_preview_swap.dylib', tmpDy);
    if (pull.rc === 0 && fs.existsSync(tmpDy) && fs.statSync(tmpDy).size > 0) {
      const buf = fs.readFileSync(tmpDy);
      const sha = machoTextSha256(buf);
      if (sha) info.engine_text_sha8 = sha.slice(0, 8);
      const hasDump = buf.includes(Buffer.from('spcam_s1_dump.bin', 'ascii'));
      info.has_dumper = hasDump;
      info.engine_mode = hasDump ? 'DEV' : 'KEYED';
    }
  } finally {
    try { if (fs.existsSync(tmpDy)) fs.unlinkSync(tmpDy); } catch (_) {}
  }
  return info;
}

function armDump(ip, keyPath, frames = 60) {
  const n = Math.max(1, Math.min(180, Number(frames) || 60));
  const info = probeDevice(ip, keyPath);
  if (!info.online) return { ok: false, message: info.error || 'Device unreachable' };
  if (!info.has_dumper) {
    return { ok: false, message: 'Phone runs KEYED ship build (.spcam_dump_s1 is DEV-only). Timer + manifest logging still work.' };
  }
  const r = sshExec(ip, keyPath, `rm -f /var/jb/tmp/spcam_s1_dump.bin /var/jb/tmp/spcam_s1_dump.bin.tmp && echo ${n} > /var/jb/tmp/.spcam_dump_s1`);
  if (r.rc !== 0) return { ok: false, message: r.stderr || 'Failed to arm dump' };
  return { ok: true, message: `Armed /var/jb/tmp/.spcam_dump_s1=${n} on ${ip}.` };
}

module.exports = {
  machoTextSha256,
  parseTarget,
  buildSshArgs,
  buildScpArgs,
  probeDevice,
  armDump,
  scpPull,
  expandHome,
};
