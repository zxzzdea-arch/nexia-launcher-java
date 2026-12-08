// Nexia Launcher Setup — ตัวติดตั้งหน้าตาใหม่ (โหลดตัวติดตั้งเต็มจาก nexiateam.site แล้วติดตั้งให้เงียบ ๆ)
// คอมไพล์ด้วย csc ของ .NET Framework 4.x ที่มากับ Windows (C# 5) — ห้ามใช้ $"", ?. , => ใน member
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Nexia Launcher Setup")]
[assembly: AssemblyProduct("Nexia Launcher")]
[assembly: AssemblyCompany("Nexia Studio")]
[assembly: AssemblyCopyright("© Nexia Studio")]
[assembly: AssemblyVersion("2.0.0.0")]
[assembly: AssemblyFileVersion("2.0.0.0")]

namespace NexiaSetup
{
    static class Program
    {
        [STAThread]
        static void Main()
        {
            try { ServicePointManager.SecurityProtocol = (SecurityProtocolType)(3072 | 12288); }
            catch { ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; }
            ServicePointManager.DefaultConnectionLimit = 8;
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm());
        }
    }

    enum Phase { Connect = 0, Download = 1, Install = 2, Done = 3 }

    class SetupForm : Form
    {
        static readonly string[] BASES = { "https://nexiateam.site/dl/", "https://nexia-launcher-api.zxzzdea.workers.dev/dl/" };
        const int W = 560, H = 380;

        // สีธีมเดียวกับลอนเชอร์
        static readonly Color BG = Color.FromArgb(11, 11, 14);
        static readonly Color CARD = Color.FromArgb(20, 20, 25);
        static readonly Color LINE = Color.FromArgb(38, 38, 46);
        static readonly Color MUTE = Color.FromArgb(140, 140, 152);
        static readonly Color DIM = Color.FromArgb(92, 92, 104);
        static readonly Color OK = Color.FromArgb(134, 227, 176);
        static readonly Color BAD = Color.FromArgb(255, 120, 120);

        readonly object lk = new object();
        Phase phase = Phase.Connect;
        string status = "กำลังเชื่อมต่อเซิร์ฟเวอร์ Nexia…";
        string version = "";
        string error = null;
        long total = 0, done = 0;
        double speed = 0;            // bytes/s (เฉลี่ยแบบลื่น)
        bool finished; volatile bool cancel;
        Thread worker;

        float shown;                 // % ที่แสดง (ไล่ตามค่าจริงให้ลื่น)
        float anim;                  // เวลาสำหรับแอนิเมชัน
        float scale = 1f;
        Image logo;
        System.Windows.Forms.Timer tick;
        Rectangle btnClose, btnMin, btnAct;
        int hover = 0;               // 1=close 2=min 3=action
        string actText = "ยกเลิก";
        int doneCountdown = -1;
        DateTime doneAt;

        Font fTitle, fSub, fBig, fBigPct, fBody, fSmall, fMono, fBtn, fStep;

        public SetupForm()
        {
            Text = "Nexia Launcher Setup";
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = BG;
            DoubleBuffered = true;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            try
            {
                Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("logo.png");
                if (s != null) logo = Image.FromStream(s);
            }
            catch { }

            using (Graphics g = CreateGraphics()) scale = Math.Max(1f, g.DpiX / 96f);
            ClientSize = new Size((int)(W * scale), (int)(H * scale));

            string thai = PickFont("Leelawadee UI", "Leelawadee", "Tahoma");
            string mono = PickFont("Cascadia Mono", "Consolas", "Courier New");
            string num = PickFont("Segoe UI Semibold", "Segoe UI", "Tahoma");
            fTitle = new Font(PickFont("Segoe UI Semibold", "Segoe UI"), 19f, FontStyle.Regular, GraphicsUnit.Pixel);
            fSub = new Font(thai, 12.5f, FontStyle.Regular, GraphicsUnit.Pixel);
            fBig = new Font(num, 54f, FontStyle.Regular, GraphicsUnit.Pixel);
            fBigPct = new Font(num, 22f, FontStyle.Regular, GraphicsUnit.Pixel);
            fBody = new Font(thai, 14f, FontStyle.Regular, GraphicsUnit.Pixel);
            fSmall = new Font(thai, 12f, FontStyle.Regular, GraphicsUnit.Pixel);
            fMono = new Font(mono, 12.5f, FontStyle.Regular, GraphicsUnit.Pixel);
            fBtn = new Font(thai, 13.5f, FontStyle.Bold, GraphicsUnit.Pixel);
            fStep = new Font(thai, 11.5f, FontStyle.Regular, GraphicsUnit.Pixel);

            btnClose = new Rectangle(W - 44, 12, 30, 30);
            btnMin = new Rectangle(W - 78, 12, 30, 30);
            btnAct = new Rectangle(W - 28 - 150, H - 20 - 40, 150, 40);

            tick = new System.Windows.Forms.Timer();
            tick.Interval = 16;
            tick.Tick += delegate { Step(); };
            tick.Start();
        }

        static string PickFont(params string[] names)
        {
            using (InstalledFontCollection fc = new InstalledFontCollection())
            {
                HashSet<string> have = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (FontFamily f in fc.Families) have.Add(f.Name);
                foreach (string n in names) if (have.Contains(n)) return n;
            }
            return SystemFonts.MessageBoxFont.FontFamily.Name;
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            try { Region = Region.FromHrgn(CreateRoundRectRgn(0, 0, ClientSize.Width + 1, ClientSize.Height + 1, (int)(36 * scale), (int)(36 * scale))); } catch { }
            Start();
        }

        void Start()
        {
            lock (lk) { phase = Phase.Connect; error = null; status = "กำลังเชื่อมต่อเซิร์ฟเวอร์ Nexia…"; done = 0; total = 0; speed = 0; cancel = false; }
            actText = "ยกเลิก";
            worker = new Thread(Run);
            worker.IsBackground = true;
            worker.Start();
        }

        // ================== งานจริง (เธรดแยก) ==================
        void Run()
        {
            try
            {
                string file = null, sha = null, baseUrl = null;
                Exception last = null;
                foreach (string b in BASES)
                {
                    try
                    {
                        string yml = GetText(b + "latest.yml?t=" + DateTime.UtcNow.Ticks);
                        file = YamlTop(yml, "path"); sha = YamlTop(yml, "sha512"); string v = YamlTop(yml, "version");
                        if (string.IsNullOrEmpty(file) || !file.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || file.IndexOfAny(new[] { '/', '\\' }) >= 0) throw new Exception("ข้อมูลเวอร์ชันไม่ถูกต้อง");
                        lock (lk) version = v;
                        baseUrl = b; break;
                    }
                    catch (Exception ex) { last = ex; }
                }
                if (baseUrl == null) throw new Exception("เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ — เช็กอินเทอร์เน็ตแล้วลองใหม่" + (last != null ? " (" + last.Message + ")" : ""));

                string dir = Path.Combine(Path.GetTempPath(), "NexiaSetup");
                Directory.CreateDirectory(dir);
                string dest = Path.Combine(dir, file);
                foreach (string old in Directory.GetFiles(dir)) if (!string.Equals(old, dest, StringComparison.OrdinalIgnoreCase) && !old.EndsWith(".part")) TryDelete(old);

                lock (lk) { phase = Phase.Download; status = "กำลังดาวน์โหลด Nexia Launcher " + (version != "" ? "v" + version : ""); }
                if (!(File.Exists(dest) && HashOk(dest, sha)))
                {
                    TryDelete(dest);
                    string part = dest + ".part";
                    Download(baseUrl, file, part);
                    if (cancel) return;
                    lock (lk) status = "กำลังตรวจสอบไฟล์…";
                    if (!HashOk(part, sha)) { TryDelete(part); throw new Exception("ไฟล์ที่โหลดมาไม่สมบูรณ์ (ตรวจ sha512 ไม่ผ่าน) — กดลองใหม่"); }
                    File.Move(part, dest);
                }
                else lock (lk) { total = done = new FileInfo(dest).Length; }
                if (cancel) return;

                lock (lk) { phase = Phase.Install; status = "กำลังติดตั้ง… ใช้เวลาไม่นาน"; }
                ProcessStartInfo psi = new ProcessStartInfo(dest, "/S");
                psi.UseShellExecute = false;
                Process p;
                try { p = Process.Start(psi); }
                catch (Exception ex) { throw new Exception("เปิดตัวติดตั้งไม่ได้ — โปรแกรมป้องกันไวรัสอาจบล็อกไว้ (" + ex.Message + ")"); }
                p.WaitForExit();
                if (p.ExitCode != 0) throw new Exception("ติดตั้งไม่สำเร็จ (รหัส " + p.ExitCode + ") — ปิด Nexia Launcher ที่เปิดอยู่แล้วลองใหม่");
                TryDelete(dest);

                lock (lk) { phase = Phase.Done; status = "ติดตั้งเสร็จแล้ว! กำลังเปิด Nexia Launcher"; finished = true; }
                LaunchApp();
            }
            catch (Exception ex)
            {
                if (cancel) return;
                lock (lk) { error = ex.Message; status = ex.Message; }
            }
        }

        void Download(string baseUrl, string file, string part)
        {
            int tries = 0;
            DateTime lastT = DateTime.UtcNow; long lastB = File.Exists(part) ? new FileInfo(part).Length : 0;
            while (true)
            {
                if (cancel) return;
                long have = File.Exists(part) ? new FileInfo(part).Length : 0;
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(baseUrl + file);
                    req.UserAgent = "NexiaSetup/2.0";
                    req.Timeout = 30000; req.ReadWriteTimeout = 30000;
                    req.AutomaticDecompression = DecompressionMethods.None;
                    if (have > 0) req.AddRange(have);
                    using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                    {
                        bool append = res.StatusCode == HttpStatusCode.PartialContent;
                        if (!append) have = 0;
                        long len = res.ContentLength;
                        lock (lk) { total = len > 0 ? have + len : 0; done = have; }
                        using (Stream s = res.GetResponseStream())
                        using (FileStream fs = new FileStream(part, append ? FileMode.Append : FileMode.Create, FileAccess.Write, FileShare.None, 1 << 16))
                        {
                            byte[] buf = new byte[1 << 16];
                            int n;
                            while ((n = s.Read(buf, 0, buf.Length)) > 0)
                            {
                                if (cancel) return;
                                fs.Write(buf, 0, n);
                                have += n;
                                DateTime now = DateTime.UtcNow;
                                double dt = (now - lastT).TotalSeconds;
                                lock (lk)
                                {
                                    done = have;
                                    if (dt >= 0.4)
                                    {
                                        double inst = (have - lastB) / dt;
                                        speed = speed <= 0 ? inst : speed * 0.7 + inst * 0.3;
                                        lastT = now; lastB = have;
                                    }
                                }
                            }
                        }
                    }
                    if (total > 0 && have < total) throw new IOException("การเชื่อมต่อขาดกลางทาง");
                    return;
                }
                catch (WebException wex)
                {
                    HttpWebResponse r = wex.Response as HttpWebResponse;
                    if (r != null && (int)r.StatusCode == 416) { TryDelete(part); }
                    else if (r != null && (int)r.StatusCode == 404) throw new Exception("ไม่พบไฟล์ติดตั้งบนเซิร์ฟเวอร์ — ลองใหม่ภายหลัง");
                    if (++tries > 6) throw new Exception("โหลดไม่สำเร็จ: " + wex.Message);
                }
                catch (IOException ioex)
                {
                    if (++tries > 6) throw new Exception("โหลดไม่สำเร็จ: " + ioex.Message);
                }
                lock (lk) { status = "เน็ตสะดุด กำลังโหลดต่อจากเดิม… (ครั้งที่ " + tries + ")"; speed = 0; }
                for (int i = 0; i < 20 && !cancel; i++) Thread.Sleep(100 * Math.Min(tries, 4));
                lock (lk) status = "กำลังดาวน์โหลด Nexia Launcher " + (version != "" ? "v" + version : "");
                lastT = DateTime.UtcNow; lastB = File.Exists(part) ? new FileInfo(part).Length : 0;
            }
        }

        static string GetText(string url)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.UserAgent = "NexiaSetup/2.0"; req.Timeout = 20000; req.ReadWriteTimeout = 20000;
            using (WebResponse res = req.GetResponse())
            using (StreamReader sr = new StreamReader(res.GetResponseStream(), Encoding.UTF8)) return sr.ReadToEnd();
        }

        // ค่าบรรทัดบนสุด (ไม่เยื้อง) ใน latest.yml เช่น "path: x.exe"
        static string YamlTop(string yml, string key)
        {
            foreach (string raw in yml.Split('\n'))
            {
                string l = raw.TrimEnd('\r');
                if (l.StartsWith(key + ":")) return l.Substring(key.Length + 1).Trim().Trim('\'', '"');
            }
            return null;
        }

        static bool HashOk(string path, string want)
        {
            if (string.IsNullOrEmpty(want)) return true;
            try
            {
                using (SHA512 h = SHA512.Create())
                using (FileStream fs = File.OpenRead(path)) return Convert.ToBase64String(h.ComputeHash(fs)) == want;
            }
            catch { return false; }
        }

        static void TryDelete(string p) { try { if (File.Exists(p)) File.Delete(p); } catch { } }

        void LaunchApp()
        {
            try
            {
                string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string progs = Path.Combine(local, "Programs");
                string exe = Path.Combine(Path.Combine(local, "Nexia Launcher"), "Nexia Launcher.exe");
                if (!File.Exists(exe)) exe = Path.Combine(Path.Combine(progs, "nexia-launcher"), "Nexia Launcher.exe");
                if (!File.Exists(exe)) exe = Path.Combine(Path.Combine(progs, "Nexia Launcher"), "Nexia Launcher.exe");
                if (File.Exists(exe)) { Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true, WorkingDirectory = Path.GetDirectoryName(exe) }); }
            }
            catch { }
        }

        // ================== หน้าจอ ==================
        void Step()
        {
            anim += 0.016f;
            float target; Phase ph; bool fin; string err;
            lock (lk) { target = total > 0 ? (float)(done * 100.0 / total) : 0; ph = phase; fin = finished; err = error; }
            if (ph >= Phase.Install) target = 100;
            shown += (target - shown) * 0.12f;
            if (Math.Abs(target - shown) < 0.05f) shown = target;

            if (err != null) actText = "ลองใหม่";
            else if (fin) actText = "เสร็จสิ้น";
            else if (ph == Phase.Install) actText = "กำลังติดตั้ง";
            else actText = "ยกเลิก";

            if (fin && doneCountdown < 0) { doneCountdown = 1; doneAt = DateTime.UtcNow; }
            if (fin && (DateTime.UtcNow - doneAt).TotalSeconds > 3.2) { tick.Stop(); Close(); return; }
            Invalidate();
        }

        static GraphicsPath Round(RectangleF r, float rad)
        {
            GraphicsPath p = new GraphicsPath();
            float d = Math.Min(rad * 2, Math.Min(r.Width, r.Height));
            if (d <= 0) { p.AddRectangle(r); return p; }
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        static string MB(long b) { return (b / 1048576.0).ToString(b < 10485760 ? "0.00" : "0.0") + " MB"; }

        static string Eta(double sec)
        {
            if (sec <= 0 || double.IsInfinity(sec) || double.IsNaN(sec)) return "";
            if (sec < 60) return "เหลือ ~" + Math.Ceiling(sec) + " วิ";
            int m = (int)(sec / 60), s = (int)(sec % 60);
            return "เหลือ ~" + m + ":" + s.ToString("00") + " นาที";
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.ScaleTransform(scale, scale);

            Phase ph; string st, err, ver; long tot, dn; double sp; bool fin;
            lock (lk) { ph = phase; st = status; err = error; ver = version; tot = total; dn = done; sp = speed; fin = finished; }

            // พื้นหลัง + แสงด้านบน
            using (SolidBrush b = new SolidBrush(BG)) g.FillRectangle(b, 0, 0, W, H);
            using (GraphicsPath gp = new GraphicsPath())
            {
                gp.AddEllipse(W / 2f - 260, -190, 520, 300);
                using (PathGradientBrush pb = new PathGradientBrush(gp))
                {
                    pb.CenterColor = Color.FromArgb(err != null ? 34 : 30, err != null ? 255 : 255, err != null ? 120 : 255, err != null ? 120 : 255);
                    pb.SurroundColors = new[] { Color.FromArgb(0, 255, 255, 255) };
                    g.FillEllipse(pb, gp.GetBounds());
                }
            }
            // ตารางจาง ๆ
            using (Pen gridPen = new Pen(Color.FromArgb(7, 255, 255, 255)))
            {
                float off = (anim * 6) % 32;
                for (float x = -32 + off; x < W; x += 32) g.DrawLine(gridPen, x, 0, x, H);
                for (float y = -32 + off; y < H; y += 32) g.DrawLine(gridPen, 0, y, W, y);
            }
            using (Pen border = new Pen(LINE)) using (GraphicsPath bp = Round(new RectangleF(0.5f, 0.5f, W - 1, H - 1), 18)) g.DrawPath(border, bp);

            // หัว: โลโก้ + ชื่อ
            if (logo != null) g.DrawImage(logo, 28, 24, 44, 44);
            using (SolidBrush w = new SolidBrush(Color.White)) g.DrawString("Nexia Launcher", fTitle, w, 82, 24);
            using (SolidBrush m = new SolidBrush(MUTE)) g.DrawString("ตัวติดตั้ง" + (ver != "" ? "  ·  v" + ver : "") + "  ·  Nexia Studio", fSub, m, 83, 49);

            // ปุ่มย่อ / ปิด
            DrawWinBtn(g, btnMin, hover == 2, false);
            DrawWinBtn(g, btnClose, hover == 1, true);

            // ขั้นตอน
            string[] steps = { "เชื่อมต่อ", "ดาวน์โหลด", "ติดตั้ง", "เสร็จ" };
            float sx = 40, sw = (W - 80) / 3f, sy = 104;
            using (Pen ln = new Pen(LINE, 2)) g.DrawLine(ln, sx, sy, W - 40, sy);
            float doneW = Math.Min((int)ph, 3) * sw + (ph == Phase.Download ? sw * shown / 100f : 0);
            if (fin) doneW = W - 80;
            using (Pen ln2 = new Pen(Color.White, 2)) g.DrawLine(ln2, sx, sy, sx + doneW, sy);
            for (int i = 0; i < 4; i++)
            {
                float cx = sx + i * sw;
                bool isDone = (int)ph > i || fin, isNow = (int)ph == i && !fin;
                Color c = err != null && isNow ? BAD : (isDone || isNow ? Color.White : DIM);
                float r = isNow ? 8 + (float)Math.Sin(anim * 4) * 1.2f : 6.5f;
                if (isNow && err == null) using (SolidBrush halo = new SolidBrush(Color.FromArgb(40, 255, 255, 255))) g.FillEllipse(halo, cx - r - 5, sy - r - 5, (r + 5) * 2, (r + 5) * 2);
                using (SolidBrush bg2 = new SolidBrush(BG)) g.FillEllipse(bg2, cx - r - 2, sy - r - 2, (r + 2) * 2, (r + 2) * 2);
                if (isDone) { using (SolidBrush cb = new SolidBrush(Color.White)) g.FillEllipse(cb, cx - r, sy - r, r * 2, r * 2); using (Pen ck = new Pen(BG, 2f)) { ck.StartCap = ck.EndCap = LineCap.Round; g.DrawLines(ck, new[] { new PointF(cx - 3, sy), new PointF(cx - 0.8f, sy + 2.4f), new PointF(cx + 3.4f, sy - 2.4f) }); } }
                else using (Pen cp = new Pen(c, 2)) g.DrawEllipse(cp, cx - r, sy - r, r * 2, r * 2);
                using (SolidBrush tb = new SolidBrush(isDone || isNow ? (err != null && isNow ? BAD : Color.White) : DIM))
                {
                    SizeF ts = g.MeasureString(steps[i], fStep);
                    float tx = i == 0 ? cx - 8 : i == 3 ? cx - ts.Width + 8 : cx - ts.Width / 2;
                    g.DrawString(steps[i], fStep, tb, tx, sy + 14);
                }
            }

            // เปอร์เซ็นต์ใหญ่
            float pct = fin ? 100 : shown;
            string big = err != null && ph == Phase.Install ? "!" : ph == Phase.Install && !fin ? "…" : ((int)Math.Floor(pct)).ToString();
            using (SolidBrush w = new SolidBrush(err != null ? BAD : Color.White))
            {
                SizeF bs = g.MeasureString(big, fBig);
                g.DrawString(big, fBig, w, 22, 150);
                if (char.IsDigit(big[0])) using (SolidBrush m = new SolidBrush(MUTE)) g.DrawString("%", fBigPct, m, 22 + bs.Width - 6, 182);
            }
            // ขวา: ขนาด / ความเร็ว
            using (SolidBrush m = new SolidBrush(MUTE)) using (SolidBrush w = new SolidBrush(Color.White))
            {
                StringFormat right = new StringFormat(); right.Alignment = StringAlignment.Far;
                string l1, l2;
                if (ph == Phase.Download && tot > 0) { l1 = MB(dn) + " / " + MB(tot); l2 = (sp > 0 ? (sp / 1048576).ToString("0.0") + " MB/s" : "—") + (sp > 0 ? "   " + Eta((tot - dn) / sp) : ""); }
                else if (ph == Phase.Download) { l1 = MB(dn); l2 = "กำลังเริ่ม…"; }
                else if (ph >= Phase.Install) { l1 = tot > 0 ? MB(tot) + "  ครบ" : "ดาวน์โหลดครบแล้ว"; l2 = fin ? "พร้อมใช้งาน" : "แตกไฟล์ลงเครื่อง"; }
                else { l1 = "—"; l2 = ""; }
                g.DrawString(l1, fMono, w, new RectangleF(W - 330, 170, 302, 20), right);
                g.DrawString(l2, fMono, m, new RectangleF(W - 330, 192, 302, 20), right);
            }

            // แถบโหลด
            RectangleF bar = new RectangleF(28, 230, W - 56, 10);
            using (GraphicsPath bp = Round(bar, 5)) using (SolidBrush b = new SolidBrush(CARD)) { g.FillPath(b, bp); using (Pen p = new Pen(LINE)) g.DrawPath(p, bp); }
            Region oldClip = g.Clip;
            using (GraphicsPath clip = Round(bar, 5)) g.SetClip(clip, CombineMode.Intersect);
            if (ph == Phase.Install && !fin && err == null)
            {
                // ช่วงติดตั้ง: แถบวิ่งไปมา
                float seg = bar.Width * 0.32f, pos = (float)((Math.Sin(anim * 2.2) + 1) / 2) * (bar.Width - seg);
                using (LinearGradientBrush lb = new LinearGradientBrush(new RectangleF(bar.X + pos, bar.Y, seg, bar.Height), Color.FromArgb(40, 255, 255, 255), Color.White, 0f))
                { ColorBlend cb = new ColorBlend(3); cb.Colors = new[] { Color.FromArgb(0, 255, 255, 255), Color.White, Color.FromArgb(0, 255, 255, 255) }; cb.Positions = new[] { 0f, .5f, 1f }; lb.InterpolationColors = cb; g.FillRectangle(lb, bar.X + pos, bar.Y, seg, bar.Height); }
            }
            else
            {
                float fw = bar.Width * pct / 100f;
                if (fw > 0.5f)
                {
                    RectangleF fill = new RectangleF(bar.X, bar.Y, fw, bar.Height);
                    using (LinearGradientBrush lb = new LinearGradientBrush(new RectangleF(bar.X, bar.Y, bar.Width, bar.Height), err != null ? BAD : Color.FromArgb(190, 190, 200), err != null ? BAD : Color.White, 0f))
                    using (GraphicsPath fp = Round(fill, 5)) g.FillPath(lb, fp);
                    if (err == null && !fin)
                    {
                        float sh = ((anim * 160) % (fw + 120)) - 60;
                        using (LinearGradientBrush shine = new LinearGradientBrush(new RectangleF(bar.X + sh, bar.Y, 60, bar.Height), Color.FromArgb(0, 255, 255, 255), Color.FromArgb(0, 255, 255, 255), 0f))
                        { ColorBlend cb = new ColorBlend(3); cb.Colors = new[] { Color.FromArgb(0, 255, 255, 255), Color.FromArgb(150, 255, 255, 255), Color.FromArgb(0, 255, 255, 255) }; cb.Positions = new[] { 0f, .5f, 1f }; shine.InterpolationColors = cb; g.FillRectangle(shine, Math.Max(bar.X, bar.X + sh), bar.Y, Math.Min(60, fw - Math.Max(0, sh)), bar.Height); }
                    }
                }
            }
            g.Clip = oldClip;

            // สถานะ
            using (SolidBrush sb = new SolidBrush(err != null ? BAD : fin ? OK : Color.FromArgb(215, 215, 222)))
                g.DrawString(st ?? "", fBody, sb, new RectangleF(28, 254, W - 56, 42));

            // แถบล่าง
            using (Pen ln = new Pen(LINE)) g.DrawLine(ln, 0, H - 80, W, H - 80);
            using (SolidBrush m = new SolidBrush(DIM))
            {
                string foot = err != null ? "ไฟล์ที่โหลดไปแล้วจะไม่หาย กดลองใหม่แล้วโหลดต่อจากเดิม"
                    : fin ? "ขอบคุณที่ใช้ Nexia Launcher"
                    : ph == Phase.Install ? "อย่าเพิ่งปิดหน้าต่างนี้"
                    : "ปิดหน้าต่างได้ — เปิดใหม่ทีหลังจะโหลดต่อจากเดิม";
                g.DrawString(foot, fSmall, m, new RectangleF(28, H - 60, W - 230, 36));
                g.DrawString("nexiateam.site", fMono, m, 28, H - 36);
            }
            DrawAction(g, ph, err, fin);
        }

        void DrawWinBtn(Graphics g, Rectangle r, bool hot, bool close)
        {
            if (hot) using (GraphicsPath p = Round(r, 8)) using (SolidBrush b = new SolidBrush(close ? Color.FromArgb(60, 255, 90, 90) : Color.FromArgb(22, 255, 255, 255))) g.FillPath(b, p);
            using (Pen pen = new Pen(hot ? Color.White : MUTE, 1.6f))
            {
                pen.StartCap = pen.EndCap = LineCap.Round;
                float cx = r.X + r.Width / 2f, cy = r.Y + r.Height / 2f;
                if (close) { g.DrawLine(pen, cx - 5, cy - 5, cx + 5, cy + 5); g.DrawLine(pen, cx + 5, cy - 5, cx - 5, cy + 5); }
                else g.DrawLine(pen, cx - 5, cy, cx + 5, cy);
            }
        }

        void DrawAction(Graphics g, Phase ph, string err, bool fin)
        {
            bool busy = ph == Phase.Install && !fin && err == null;
            bool primary = err != null || fin;
            using (GraphicsPath p = Round(btnAct, 11))
            {
                Color fill = primary ? (hover == 3 ? Color.FromArgb(230, 230, 236) : Color.White) : (hover == 3 && !busy ? Color.FromArgb(30, 255, 255, 255) : Color.FromArgb(12, 255, 255, 255));
                using (SolidBrush b = new SolidBrush(fill)) g.FillPath(b, p);
                if (!primary) using (Pen pen = new Pen(LINE)) g.DrawPath(pen, p);
            }
            StringFormat c = new StringFormat(); c.Alignment = StringAlignment.Center; c.LineAlignment = StringAlignment.Center;
            using (SolidBrush tb = new SolidBrush(primary ? BG : busy ? DIM : Color.White)) g.DrawString(actText, fBtn, tb, btnAct, c);
        }

        // ================== เมาส์ ==================
        Point Unscale(Point p) { return new Point((int)(p.X / scale), (int)(p.Y / scale)); }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            Point p = Unscale(e.Location);
            int h = btnClose.Contains(p) ? 1 : btnMin.Contains(p) ? 2 : btnAct.Contains(p) ? 3 : 0;
            if (h != hover) { hover = h; Cursor = h != 0 ? Cursors.Hand : Cursors.Default; }
        }

        protected override void OnMouseLeave(EventArgs e) { base.OnMouseLeave(e); hover = 0; Cursor = Cursors.Default; }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            Point p = Unscale(e.Location);
            if (btnClose.Contains(p)) { TryClose(); return; }
            if (btnMin.Contains(p)) { WindowState = FormWindowState.Minimized; return; }
            if (btnAct.Contains(p)) { Action(); return; }
            if (e.Button == MouseButtons.Left) { ReleaseCapture(); SendMessage(Handle, 0xA1, (IntPtr)2, IntPtr.Zero); } // ลากหน้าต่าง
        }

        void Action()
        {
            Phase ph; string err; bool fin;
            lock (lk) { ph = phase; err = error; fin = finished; }
            if (err != null) { Start(); return; }
            if (fin) { Close(); return; }
            if (ph == Phase.Install) return;
            TryClose();
        }

        void TryClose()
        {
            Phase ph; bool fin; string err;
            lock (lk) { ph = phase; fin = finished; err = error; }
            if (ph == Phase.Install && !fin && err == null)
            {
                MessageBox.Show(this, "กำลังติดตั้งอยู่ รอสักครู่จนเสร็จนะ", "Nexia Launcher", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            Close();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            Phase ph; bool fin; string err;
            lock (lk) { ph = phase; fin = finished; err = error; }
            if (e.CloseReason == CloseReason.UserClosing && ph == Phase.Install && !fin && err == null) { e.Cancel = true; return; }
            cancel = true;
            base.OnFormClosing(e);
        }

        protected override CreateParams CreateParams
        {
            get { CreateParams cp = base.CreateParams; cp.ClassStyle |= 0x20000; /* CS_DROPSHADOW */ return cp; }
        }

        [DllImport("gdi32.dll")] static extern IntPtr CreateRoundRectRgn(int l, int t, int r, int b, int w, int h);
        [DllImport("user32.dll")] static extern bool ReleaseCapture();
        [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
    }
}
