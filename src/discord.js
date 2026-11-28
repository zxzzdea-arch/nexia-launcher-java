// Discord Rich Presence — แสดงสถานะบน Discord ว่าอยู่ใน Nexia / กำลังอัปเดต / กำลังเล่น instance ไหน
const { Client } = require('@xhayper/discord-rpc');

const MIN_GAP_MS = 4500; // Discord จำกัด ~5 ครั้ง / 20 วิ

class Presence {
  constructor(clientId, log = () => {}) {
    this.clientId = clientId;
    this.log = log;
    this.client = null;
    this.ready = false;
    this.enabled = true;
    this.want = null;      // activity ล่าสุดที่อยากแสดง
    this.sentKey = '';
    this.lastSent = 0;
    this.timer = null;
    this.retry = null;
  }

  get configured() { return /^\d{15,25}$/.test(String(this.clientId || '')); }

  start() {
    if (!this.configured || !this.enabled || this.client) return;
    const c = new Client({ clientId: this.clientId, transport: { type: 'ipc' } });
    this.client = c;
    c.on('ready', () => { this.ready = true; this.sentKey = ''; this.log('เชื่อม Discord แล้ว — แสดงสถานะบนโปรไฟล์'); this.flush(); });
    c.on('disconnected', () => { this.ready = false; this.reconnectLater(); });
    c.login().catch(() => this.reconnectLater()); // Discord ไม่ได้เปิด → ลองใหม่ทีหลัง
  }

  reconnectLater() {
    this.ready = false;
    const old = this.client; this.client = null;
    old?.destroy().catch(() => {});
    clearTimeout(this.retry);
    if (this.enabled) this.retry = setTimeout(() => this.start(), 30000);
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (!on) { clearTimeout(this.retry); clearTimeout(this.timer); this.client?.user?.clearActivity().catch(() => {}); this.client?.destroy().catch(() => {}); this.client = null; this.ready = false; }
    else this.start();
  }

  set(activity) { this.want = activity; this.flush(); }

  flush() {
    if (!this.ready || !this.client?.user || !this.want) return;
    const key = JSON.stringify(this.want);
    if (key === this.sentKey) return;
    const wait = this.lastSent + MIN_GAP_MS - Date.now();
    if (wait > 0) { clearTimeout(this.timer); this.timer = setTimeout(() => this.flush(), wait); return; }
    this.sentKey = key; this.lastSent = Date.now();
    this.client.user.setActivity({ ...this.want, instance: false }).catch((e) => this.log('ตั้งสถานะ Discord ไม่สำเร็จ: ' + e.message, 'warn'));
  }

  async stop() { try { await this.client?.user?.clearActivity(); await this.client?.destroy(); } catch {} }
}

module.exports = { Presence };
