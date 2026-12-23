// USB connections. Wisycom's USB units are standard USB serial (CDC-ACM)
// devices, vendor id 0x2860: no driver to install, and the same NETv2/NETv21
// byte stream as their Ethernet ports.
//
//   openSerial(path)      -> a socket-like object (write, destroy, 'data', 'close')
//   listWisycomPorts()    -> [{ path, productId }] for every Wisycom USB device present

import fs from 'node:fs';
import tty from 'node:tty';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, existsSync, realpathSync } from 'node:fs';

export const WISYCOM_USB_VENDOR = 0x2860;
/** FTDI FT232R USB-serial, used by some camera-receiver adapters. Shared by many products: a port is only kept once its unit identifies as Wisycom. */
export const FTDI_VENDOR = 0x0403;
export const FTDI_FT232R = 0x6001;
const wanted = (vid, pid, ftdi) => vid === WISYCOM_USB_VENDOR || (ftdi && vid === FTDI_VENDOR && pid === FTDI_FT232R);

/** USB product ids Wisycom assigns, where known. */
export const USB_PRODUCTS = {
  0x1000: 'MPR30-ENG', 0x1001: 'MPR30-IEM', 0x1002: 'MPR30-IFB', 0x1003: 'UPKmini', 0x1004: 'MPR50-IEM',
  0x1005: 'MPR52-ENG', 0x1006: 'MPR51-ENG', 0x1007: 'MPR50-IFB', 0x1008: 'MCR54', 0x1009: 'RPU500',
  0x100a: 'MRK16', 0x100b: 'MTP60',
};

const run = (cmd, args, timeoutMs = 3000) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });

const configure = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 3000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, _stdout, stderr) => {
    if (err) return reject(new Error(`${cmd} serial configuration failed: ${String(stderr || err.message).trim()}`, { cause: err }));
    resolve();
  });
});

/**
 * Opens a serial device for reading and writing.
 * POSIX: a non-blocking tty stream in raw mode. Windows: the COM device path.
 */
export function openSerial(path, { baud = 115200 } = {}) {
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      const dev = /^\\\\\.\\/.test(path) ? path : `\\\\.\\${path}`;
      configure('mode', [`${path.replace(/^\\\\\.\\/, '')}:`, `baud=${baud}`, 'parity=n', 'data=8', 'stop=1', 'dtr=on', 'rts=off']).then(() => {
        fs.open(dev, 'r+', (err, fd) => {
          if (err) return reject(err);
          resolve(wrapFd(fd, fs.createReadStream(null, { fd, autoClose: false }), (b, cb) => fs.write(fd, b, cb)));
        });
      }, reject);
      return;
    }
    fs.open(path, fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK, async (err, fd) => {
      if (err) return reject(err);
      // 115200 8N1, no flow control. Set while the port is held open, so the setting stays.
      // A real UART adapter needs it; a unit's own USB port ignores it.
      let rs, ws;
      try {
        await configure('stty', [process.platform === 'darwin' ? '-f' : '-F', path, String(baud), 'cs8', '-parenb', '-cstopb', 'clocal', '-crtscts', 'raw', '-echo']);
        rs = new tty.ReadStream(fd);
        rs.setRawMode(true);
        ws = new tty.WriteStream(fd);
      } catch (e) {
        try { fs.closeSync(fd); } catch {}
        return reject(e);
      }
      resolve(wrapFd(fd, rs, (b, cb) => ws.write(b, cb), () => { try { ws.destroy(); } catch {} }));
    });
  });
}

function wrapFd(fd, readable, write, extraClose = () => {}) {
  const s = new EventEmitter();
  s.destroyed = false;
  s.readyState = 'open';
  s.write = (b) => {
    if (s.destroyed) return false;
    write(b, (err) => { if (err) s.destroy(); });
    return true;
  };
  s.destroy = () => {
    if (s.destroyed) return;
    s.destroyed = true;
    s.readyState = 'closed';
    try { readable.destroy(); } catch {}
    extraClose();
    try { fs.closeSync(fd); } catch {}
    s.emit('close');
  };
  readable.on('data', (d) => s.emit('data', d));
  readable.on('error', () => s.destroy());
  readable.on('end', () => s.destroy());
  return s;
}

// ---------------------------------------------------------------- enumeration

const hex = (n) => Number.parseInt(String(n), 16);

/** macOS: USB devices from the I/O registry, with the serial device each one provides. */
async function listMac(ftdi) {
  const out = await run('ioreg', ['-r', '-c', 'IOUSBHostDevice', '-l', '-w', '0']);
  const ports = [];
  // one top-level block per USB device; its children carry the callout device path
  for (const block of out.split(/\n(?=\+-o )/)) {
    const vid = /"idVendor" = (\d+)/.exec(block);
    const pid = /"idProduct" = (\d+)/.exec(block);
    if (!vid || !wanted(Number(vid[1]), pid ? Number(pid[1]) : -1, ftdi)) continue;
    const serial = /"USB Serial Number" = "([^"]*)"/.exec(block);
    for (const m of block.matchAll(/"IOCalloutDevice" = "([^"]+)"/g)) {
      ports.push({ path: m[1], productId: pid ? Number(pid[1]) : null, serialNumber: serial?.[1] ?? null });
    }
  }
  return ports;
}

/** Linux: /sys tells which ttyACM belongs to which USB vendor. */
function listLinux(ftdi) {
  const ports = [];
  let names = [];
  try { names = readdirSync('/sys/class/tty').filter((n) => /^tty(ACM|USB)\d+$/.test(n)); } catch { return ports; }
  for (const n of names) {
    try {
      let dir = realpathSync(`/sys/class/tty/${n}/device`);
      for (let i = 0; i < 4 && dir !== '/'; i++) {
        if (existsSync(`${dir}/idVendor`)) {
          const vid = hex(readFileSync(`${dir}/idVendor`, 'utf8').trim());
          const pid = hex(readFileSync(`${dir}/idProduct`, 'utf8').trim());
          if (wanted(vid, pid, ftdi)) ports.push({ path: `/dev/${n}`, productId: pid, serialNumber: null });
          break;
        }
        dir = dir.replace(/\/[^/]+$/, '');
      }
    } catch {}
  }
  return ports;
}

/** Windows: Plug and Play names the COM port of each device with the Wisycom vendor id. */
async function listWindows(ftdi) {
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_PnPEntity | Where-Object { $_.PNPDeviceID -match 'VID_(2860|0403)' -and $_.Name -match '\\(COM\\d+\\)' } | ForEach-Object { $_.PNPDeviceID + '|' + $_.Name }"], 8000);
  const ports = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /VID_([0-9A-F]{4})[&+]PID_([0-9A-F]{4}).*\|.*\((COM\d+)\)/i.exec(line);
    if (m && wanted(hex(m[1]), hex(m[2]), ftdi)) ports.push({ path: m[3], productId: hex(m[2]), serialNumber: null });
  }
  return ports;
}

/** Every Wisycom USB serial device on this computer. Nothing else is ever opened. */
export async function listWisycomPorts({ ftdi = false } = {}) {
  try {
    if (process.platform === 'darwin') return await listMac(ftdi);
    if (process.platform === 'linux') return listLinux(ftdi);
    if (process.platform === 'win32') return await listWindows(ftdi);
  } catch {}
  return [];
}
