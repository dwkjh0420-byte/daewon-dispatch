// 대원물류 배차운영센터 (배차관리자 PC 프로그램)
// - 배차운영센터 화면을 프로그램 창 안(Edge WebView2)에 띄운다. 주소창·브라우저 메뉴 없이 일반 프로그램처럼 쓴다.
// - 창 안에서 로그인한 계정으로 몇 초마다 신규오더·오더수정을 확인해 오른쪽 아래 팝업으로 알린다.
// - 팝업은 누르거나 X를 누를 때까지 남는다. 누르면 이 창에서 해당 오더를 연다.
// - 창을 닫아도 트레이에서 계속 알림을 받는다(종료는 트레이 메뉴).
// Windows 기본 .NET Framework 4.x의 csc.exe(C# 5)로 빌드한다: build.cmd 참고.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Media;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

[assembly: AssemblyTitle("대원물류 배차운영센터")]
[assembly: AssemblyProduct("대원물류 배차운영센터")]
[assembly: AssemblyVersion("2.0.0.0")]

namespace Daewon.Alarm
{
    static class Program
    {
        public const string AppName = "대원물류 배차운영센터";
        public const int PollSeconds = 5;
        public const int DisconnectWarnSeconds = 60;

        [STAThread]
        static int Main(string[] args)
        {
            bool created;
            using (var mutex = new Mutex(true, "Local\\DaewonDispatchAlarm", out created))
            {
                if (!created)
                {
                    // 이미 켜져 있으면 그 창을 앞으로 가져오게 신호만 보낸다.
                    NativeMethods.PostMessage((IntPtr)0xffff, NativeMethods.ShowMeMessage, IntPtr.Zero, IntPtr.Zero);
                    return 0;
                }
                try { NativeMethods.SetProcessDPIAware(); } catch { } // 고해상도 화면에서 글자가 흐려지지 않게
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                var app = new App(args);
                if (!app.Cancelled) Application.Run(app);
                GC.KeepAlive(mutex);
            }
            return 0;
        }
    }

    // ---------- 설정 ----------
    class Settings
    {
        public string Url = "https://daewon-dispatch.vercel.app";
        public bool Sound = true;
        public bool Repeat = true;
        public int RepeatMinutes = 5;
        public bool OthersToo = false;
        public Rectangle Bounds = Rectangle.Empty;
        public bool Maximized = true;
        public bool Configured = false;

        public static string Folder { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DaewonAlarm"); } }
        static string FilePath { get { return Path.Combine(Folder, "settings.json"); } }

        public static Settings Load()
        {
            var s = new Settings();
            try
            {
                if (!File.Exists(FilePath)) return s;
                var d = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(FilePath, Encoding.UTF8));
                s.Url = Str(d, "url", s.Url);
                // 12/18 가출시: 예전 기본값(데모 127.0.0.1:4188)으로 저장돼 있으면 운영 주소로 바꾼다. 데모는 localhost:4188로 직접 넣으면 된다.
                if ((s.Url ?? "").Trim().TrimEnd('/') == "http://127.0.0.1:4188") s.Url = "https://daewon-dispatch.vercel.app";
                s.Sound = Bool(d, "sound", true);
                s.Repeat = Bool(d, "repeat", true);
                s.OthersToo = Bool(d, "othersToo", false);
                s.Maximized = Bool(d, "maximized", true);
                s.Configured = true;
                object m; if (d.TryGetValue("repeatMinutes", out m)) s.RepeatMinutes = Math.Max(1, Math.Min(60, Convert.ToInt32(m)));
                string b = Str(d, "bounds", "");
                var p = b.Split(',');
                if (p.Length == 4) s.Bounds = new Rectangle(int.Parse(p[0]), int.Parse(p[1]), int.Parse(p[2]), int.Parse(p[3]));
            }
            catch { }
            return s;
        }

        public void Save()
        {
            try
            {
                Directory.CreateDirectory(Folder);
                var d = new Dictionary<string, object>();
                d["url"] = Url; d["sound"] = Sound; d["repeat"] = Repeat; d["repeatMinutes"] = RepeatMinutes; d["othersToo"] = OthersToo;
                d["maximized"] = Maximized;
                d["bounds"] = Bounds.IsEmpty ? "" : Bounds.X + "," + Bounds.Y + "," + Bounds.Width + "," + Bounds.Height;
                File.WriteAllText(FilePath, new JavaScriptSerializer().Serialize(d), Encoding.UTF8);
            }
            catch { }
        }

        public string Site
        {
            get
            {
                string u = (Url ?? "").Trim().TrimEnd('/');
                if (!u.StartsWith("http://", StringComparison.OrdinalIgnoreCase) && !u.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) u = "https://" + u;
                return u;
            }
        }

        static string Str(Dictionary<string, object> d, string k, string def) { object v; return d.TryGetValue(k, out v) && v != null ? v.ToString() : def; }
        static bool Bool(Dictionary<string, object> d, string k, bool def) { object v; return d.TryGetValue(k, out v) && v is bool ? (bool)v : def; }

        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        public static bool AutoStart
        {
            get
            {
                try { using (var k = Registry.CurrentUser.OpenSubKey(RunKey)) return k != null && k.GetValue("DaewonAlarm") != null; }
                catch { return false; }
            }
            set
            {
                using (var k = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (value) k.SetValue("DaewonAlarm", "\"" + Application.ExecutablePath + "\" --background");
                    else if (k.GetValue("DaewonAlarm") != null) k.DeleteValue("DaewonAlarm");
                }
            }
        }
    }

    // ---------- 프로그램 전체(창 + 트레이 + 알림) ----------
    class App : ApplicationContext
    {
        public bool Cancelled;
        Settings settings;
        MainWindow window;
        readonly NotifyIcon tray = new NotifyIcon();
        readonly List<AlertPopup> shown = new List<AlertPopup>();
        readonly Queue<AlertEvent> waiting = new Queue<AlertEvent>();
        readonly List<AlertEvent> history = new List<AlertEvent>();
        readonly SeenSet seen = new SeenSet();
        readonly System.Windows.Forms.Timer poll = new System.Windows.Forms.Timer();
        readonly System.Windows.Forms.Timer repeatTimer = new System.Windows.Forms.Timer();
        AlertPopup warning, morePopup;
        string warningKind = "";
        HistoryForm historyForm;
        Icon iconOk, iconBadge, iconOff;
        ToolStripMenuItem soundItem, repeatItem, othersItem, autoItem;
        bool exiting, trayHintShown;

        // 알림 확인 상태
        string cursor;
        int seq, pendingSeq;
        DateTime pendingAt, lastOk = DateTime.Now, startedAt = DateTime.Now, lastReload = DateTime.Now;
        bool everSignedIn, online;
        string status = "연결 준비 중";

        public App(string[] args)
        {
            settings = Settings.Load();
            if (!settings.Configured)
            {
                using (var f = new ServerForm(settings, true))
                {
                    if (f.ShowDialog() != DialogResult.OK) { Cancelled = true; return; }
                }
                settings.Configured = true;
                settings.Save();
            }
            iconOk = Art.TrayIcon(Color.FromArgb(37, 99, 235), false);
            iconBadge = Art.TrayIcon(Color.FromArgb(37, 99, 235), true);
            iconOff = Art.TrayIcon(Color.FromArgb(120, 120, 120), false);
            tray.Icon = iconOff; tray.Text = Program.AppName; tray.Visible = true;
            tray.DoubleClick += delegate { ShowWindow(); };
            tray.BalloonTipClicked += delegate { if (balloonAction != null) balloonAction(); };
            BuildMenu();

            window = new MainWindow(settings);
            window.Icon = Art.AppIcon();
            window.FormClosing += OnWindowClosing;
            window.WebMessage += OnWebMessage;
            window.DownloadDone += delegate (string path) { Balloon("엑셀 파일을 저장했습니다", Path.GetFileName(path) + "\n누르면 저장한 폴더를 엽니다.", delegate { try { Process.Start("explorer.exe", "/select,\"" + path + "\""); } catch { } }); };
            window.ShowMe += delegate { ShowWindow(); };
            MainForm = null;
            bool background = Array.IndexOf(args, "--background") >= 0;
            // Windows 시작 때 자동 실행이면 작업 표시줄에 최소화해 둔다(알림은 그대로 받음).
            if (background) window.WindowState = FormWindowState.Minimized;
            window.Show();

            repeatTimer.Tick += delegate { RepeatSound(); };
            ApplyRepeat();
            poll.Interval = Program.PollSeconds * 1000;
            poll.Tick += delegate { Poll(); };
            poll.Start();
        }

        Action balloonAction;
        void Balloon(string title, string text, Action click)
        {
            balloonAction = click;
            tray.ShowBalloonTip(6000, title, text, ToolTipIcon.Info);
        }

        void BuildMenu()
        {
            var m = new ContextMenuStrip();
            m.Items.Add("배차운영센터 열기", null, delegate { ShowWindow(); });
            m.Items.Add("최근 알림 기록", null, delegate { ShowHistory(); });
            m.Items.Add("팝업 모두 확인(닫기)", null, delegate { CloseAll(); });
            m.Items.Add("알림 시험", null, delegate { TestAlert(); });
            m.Items.Add(new ToolStripSeparator());
            soundItem = new ToolStripMenuItem("알림 소리", null, delegate { settings.Sound = !settings.Sound; soundItem.Checked = settings.Sound; settings.Save(); });
            soundItem.Checked = settings.Sound;
            repeatItem = new ToolStripMenuItem("확인 전까지 " + settings.RepeatMinutes + "분마다 다시 울림", null, delegate { settings.Repeat = !settings.Repeat; repeatItem.Checked = settings.Repeat; settings.Save(); ApplyRepeat(); });
            repeatItem.Checked = settings.Repeat;
            othersItem = new ToolStripMenuItem("다른 배차관리자가 입력·수정한 건도 알림", null, delegate { settings.OthersToo = !settings.OthersToo; othersItem.Checked = settings.OthersToo; settings.Save(); });
            othersItem.Checked = settings.OthersToo;
            autoItem = new ToolStripMenuItem("Windows 시작 시 자동 실행", null, delegate
            {
                try { Settings.AutoStart = !Settings.AutoStart; } catch (Exception ex) { MessageBox.Show(ex.Message, Program.AppName); }
                autoItem.Checked = Settings.AutoStart;
            });
            autoItem.Checked = Settings.AutoStart;
            m.Items.Add(soundItem); m.Items.Add(repeatItem); m.Items.Add(othersItem); m.Items.Add(autoItem);
            m.Items.Add("서버 주소 설정", null, delegate { ChangeServer(); });
            m.Items.Add("화면 새로고침", null, delegate { window.Reload(); });
            m.Items.Add(new ToolStripSeparator());
            m.Items.Add("종료", null, delegate { AskExit(); });
            tray.ContextMenuStrip = m;
        }

        void ChangeServer()
        {
            using (var f = new ServerForm(settings, false))
            {
                if (f.ShowDialog() != DialogResult.OK) return;
            }
            settings.Save();
            cursor = null; pendingSeq = 0; everSignedIn = false; startedAt = DateTime.Now;
            window.Home();
            ShowWindow();
        }

        void ShowWindow()
        {
            if (window.IsDisposed) return;
            if (!window.Visible) window.Show();
            if (window.WindowState == FormWindowState.Minimized) window.WindowState = settings.Maximized ? FormWindowState.Maximized : FormWindowState.Normal;
            window.Activate();
            window.BringToFront();
        }

        void OnWindowClosing(object sender, FormClosingEventArgs e)
        {
            window.Remember();
            if (exiting) return;
            if (e.CloseReason == CloseReason.UserClosing)
            {
                // 창을 닫아도 알림은 계속 받아야 하므로 숨기기만 한다.
                e.Cancel = true;
                window.Hide();
                if (!trayHintShown)
                {
                    trayHintShown = true;
                    Balloon(Program.AppName, "창을 닫아도 신규오더·오더수정 알림은 계속 받습니다.\n완전히 끄려면 트레이 아이콘 → 종료.", delegate { ShowWindow(); });
                }
            }
        }

        void AskExit()
        {
            if (MessageBox.Show("종료하면 신규오더·오더수정 알림을 받을 수 없습니다.\n종료할까요?", Program.AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            exiting = true;
            poll.Stop(); repeatTimer.Stop();
            foreach (AlertPopup p in shown.ToArray()) p.Close();
            window.Remember(); settings.Save();
            tray.Visible = false; tray.Dispose();
            window.Close();
            ExitThread();
        }

        // ----- 알림 확인: 창 안 화면(같은 로그인)으로 서버에 묻는다 -----
        void Poll()
        {
            if (exiting) return;
            if (pendingSeq != 0)
            {
                if ((DateTime.Now - pendingAt).TotalSeconds < 20) return;
                pendingSeq = 0;
                Failed("화면이 응답하지 않습니다.");
                return;
            }
            if (!window.PageReady)
            {
                Failed(window.PageError ?? "화면을 여는 중입니다.");
                // 서버가 꺼져 있었다면 15초마다 다시 열어 본다.
                if (window.PageError != null && (DateTime.Now - lastReload).TotalSeconds >= 15) { lastReload = DateTime.Now; window.Reload(); }
                return;
            }
            Ask();
        }

        void Ask()
        {
            pendingSeq = ++seq; pendingAt = DateTime.Now;
            var m = new Dictionary<string, object>();
            m["type"] = "dw-alerts"; m["seq"] = pendingSeq; m["after"] = cursor;
            if (!window.Post(new JavaScriptSerializer().Serialize(m))) { pendingSeq = 0; Failed("화면을 여는 중입니다."); }
        }

        void OnWebMessage(Dictionary<string, object> msg)
        {
            object t; if (!msg.TryGetValue("type", out t) || (string)t != "dw-alerts") return;
            int s = Convert.ToInt32(msg["seq"]);
            if (s != pendingSeq) return;
            pendingSeq = 0;
            int code = Convert.ToInt32(msg["status"]);
            string body = Convert.ToString(msg["body"]);
            Dictionary<string, object> d = null;
            try { d = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(body); } catch { }
            string error = null;
            if (d != null) { object e; if (d.TryGetValue("error", out e) && e != null) error = e.ToString(); }
            if (code == 200 && d != null) { Received(d); return; }
            if (code == 401) { SignedOut(); return; }
            if (code == 403) { Problem("login", "배차관리자 계정으로 로그인해야 알림이 옵니다", "지금 로그인한 계정은 알림을 받을 수 없습니다. 눌러서 배차관리자 계정으로 다시 로그인하세요."); online = false; status = "배차관리자 계정 아님"; UpdateTray(); return; }
            if (code == 404) { Failed("서버가 알림 기능이 없는 예전 버전입니다. 데모라면 Start-Demo 실행 창을 닫고 다시 켜세요."); return; }
            Failed(error ?? (code == 0 ? "서버에 연결할 수 없습니다." : "서버 응답 오류 (HTTP " + code + ")"));
        }

        void Received(Dictionary<string, object> d)
        {
            Feed feed = Feed.From(d, settings.Site);
            everSignedIn = true;
            if (cursor == null) cursor = feed.Cursor;   // 처음 로그인: 지금 위치부터 받는다
            else
            {
                var batch = new List<AlertEvent>();
                foreach (AlertEvent e in feed.Events)
                {
                    if (!seen.Add(e.Id) || e.ByMe) continue;
                    if (e.ByRole == "admin" && !settings.OthersToo) continue;
                    batch.Add(e);
                }
                cursor = feed.Cursor;
                if (batch.Count > 0) Show(batch);
            }
            lastOk = DateTime.Now;
            online = true;
            status = "알림 받는 중 · " + DateTime.Now.ToString("HH:mm:ss") + " 확인";
            if (warning != null) { var w = warning; warning = null; warningKind = ""; w.Close(); }
            UpdateTray();
            if (feed.More) Ask();
        }

        void SignedOut()
        {
            online = false;
            status = "로그인하면 알림이 시작됩니다";
            UpdateTray();
            // 로그인이 풀렸거나, 켜고 나서 30초가 지나도 로그인하지 않았으면 눈에 띄게 알린다.
            if (everSignedIn || (DateTime.Now - startedAt).TotalSeconds >= 30)
                Problem("login", everSignedIn ? "로그인이 풀려 알림이 멈췄습니다" : "로그인해야 알림을 받습니다", "배차관리자 계정으로 로그인해야 신규오더·오더수정 알림이 옵니다.\n누르면 로그인 화면을 엽니다.");
        }

        void Failed(string msg)
        {
            online = false;
            if (status.StartsWith("알림 받는 중")) status = "연결 재시도 중";
            UpdateTray();
            if ((DateTime.Now - lastOk).TotalSeconds >= Program.DisconnectWarnSeconds)
                Problem("down", "알림 서버와 연결이 끊겼습니다", msg + "\n" + lastOk.ToString("HH:mm") + " 이후 알림은 다시 연결되면 바로 띄웁니다.");
        }

        void Problem(string kind, string title, string text)
        {
            if (warning != null && warningKind == kind) { warning.SetText(title, text); return; }
            if (warning != null) { var w = warning; warning = null; w.Close(); }
            warningKind = kind;
            warning = new AlertPopup(null, title, text, Color.FromArgb(220, 38, 38));
            warning.Clicked += delegate { ShowWindow(); };
            warning.FormClosed += delegate (object s, FormClosedEventArgs a) { if (warning == s) { warning = null; warningKind = ""; } shown.Remove((AlertPopup)s); Layout(); UpdateTray(); };
            shown.Add(warning);
            warning.Show();
            Layout();
            Ding();
        }

        void UpdateTray()
        {
            int unread = 0;
            foreach (AlertPopup p in shown) if (p.Event != null) unread++;
            unread += waiting.Count;
            tray.Icon = !online ? iconOff : unread > 0 ? iconBadge : iconOk;
            string t = Program.AppName + "\n" + status + (unread > 0 ? "\n확인 안 한 알림 " + unread + "건" : "");
            tray.Text = t.Length > 63 ? t.Substring(0, 63) : t;
            window.SetUnread(unread);
        }

        // ----- 팝업 -----
        void Show(List<AlertEvent> batch)
        {
            foreach (AlertEvent e in batch) { history.Insert(0, e); waiting.Enqueue(e); }
            if (history.Count > 300) history.RemoveRange(300, history.Count - 300);
            if (historyForm != null && !historyForm.IsDisposed) historyForm.Fill(history);
            Pump();
            Ding();
            window.Flash();
            window.RefreshList();   // 창 안 목록도 바로 새로 읽어 새 오더가 보이게
        }

        int MaxVisible()
        {
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            return Math.Max(1, Math.Min(6, (area.Height - Art.S(16)) / (AlertPopup.PopupHeight + Art.S(8)) - 1));
        }

        void Pump()
        {
            int alertsShown = 0;
            foreach (AlertPopup p in shown) if (p.Event != null) alertsShown++;
            while (waiting.Count > 0 && alertsShown < MaxVisible())
            {
                var p = new AlertPopup(waiting.Dequeue());
                p.Clicked += OnPopupClicked;
                p.FormClosed += OnPopupClosed;
                shown.Add(p);
                alertsShown++;
                p.Show();
            }
            UpdateMore();
            Layout();
            UpdateTray();
        }

        void UpdateMore()
        {
            if (waiting.Count == 0)
            {
                if (morePopup != null) { var m = morePopup; morePopup = null; m.Close(); }
                return;
            }
            string text = "확인 안 한 알림 " + waiting.Count + "건이 더 있습니다.\n아래 알림을 확인하면 차례로 나옵니다. 누르면 최근 알림 기록을 엽니다.";
            if (morePopup == null)
            {
                morePopup = new AlertPopup(null, "알림 " + waiting.Count + "건 더 있음", text, Color.FromArgb(71, 85, 105));
                morePopup.Clicked += delegate { ShowHistory(); };
                morePopup.FormClosed += delegate (object s, FormClosedEventArgs a) { if (morePopup == s) morePopup = null; shown.Remove((AlertPopup)s); Layout(); UpdateTray(); };
                shown.Add(morePopup);
                morePopup.Show();
            }
            else morePopup.SetText("알림 " + waiting.Count + "건 더 있음", text);
        }

        void OnPopupClicked(object sender, EventArgs e)
        {
            var p = (AlertPopup)sender;
            if (p.Event == null) return;
            ShowWindow();
            if (!string.IsNullOrEmpty(p.Event.OrderId)) window.OpenOrder(p.Event.OrderId);
        }

        void OnPopupClosed(object sender, FormClosedEventArgs e)
        {
            shown.Remove((AlertPopup)sender);
            if (!exiting) Pump();
        }

        void Layout()
        {
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            int gap = Art.S(8), y = area.Bottom - gap;
            var order = new List<AlertPopup>();
            foreach (AlertPopup p in shown) if (p.Event != null) order.Add(p);
            if (morePopup != null) order.Add(morePopup);
            foreach (AlertPopup p in order)
            {
                y -= p.Height;
                p.Location = new Point(area.Right - p.Width - gap, Math.Max(area.Top, y));
                y -= gap;
            }
            // 연결·로그인 경고는 알림 줄 왼쪽에 따로 띄워 알림을 가리지 않는다.
            if (warning != null) warning.Location = new Point(area.Right - warning.Width * 2 - gap * 2, area.Bottom - gap - warning.Height);
        }

        void CloseAll()
        {
            waiting.Clear();
            foreach (AlertPopup p in shown.ToArray()) if (p.Event != null || p == morePopup) p.Close();
            UpdateTray();
        }

        void Ding()
        {
            if (!settings.Sound) return;
            try { Art.Chime.Stop(); Art.Chime.Play(); } catch { SystemSounds.Asterisk.Play(); }
        }

        void ApplyRepeat()
        {
            repeatTimer.Stop();
            repeatTimer.Interval = Math.Max(1, settings.RepeatMinutes) * 60 * 1000;
            if (settings.Repeat) repeatTimer.Start();
        }

        void RepeatSound()
        {
            foreach (AlertPopup p in shown) if (p.Event != null) { Ding(); window.Flash(); foreach (AlertPopup q in shown) q.BringFront(); return; }
        }

        void TestAlert()
        {
            var e = new AlertEvent();
            e.Id = Guid.NewGuid().ToString(); e.Kind = "new"; e.Title = "프린트박스 신규오더 (시험)";
            e.Body = "알림 시험입니다. 실제 오더가 아닙니다.\n누르면 배차운영센터 창을 엽니다.";
            e.Url = settings.Site + "/";
            Show(new List<AlertEvent> { e });
        }

        void ShowHistory()
        {
            if (historyForm == null || historyForm.IsDisposed)
                historyForm = new HistoryForm(delegate (AlertEvent e) { ShowWindow(); if (!string.IsNullOrEmpty(e.OrderId)) window.OpenOrder(e.OrderId); });
            historyForm.Fill(history);
            historyForm.Show();
            historyForm.Activate();
        }
    }

    // ---------- 메인 창: 배차운영센터 화면을 프로그램 안에 ----------
    class MainWindow : Form
    {
        readonly WebView2 web = new WebView2();
        readonly Panel cover = new Panel();
        readonly Label coverTitle = new Label(), coverText = new Label();
        readonly Button retry = new Button();
        readonly Settings settings;
        string baseTitle = Program.AppName;
        bool ready;
        public bool PageReady { get { return ready; } }
        public string PageError;
        public event Action<Dictionary<string, object>> WebMessage;
        public event Action<string> DownloadDone;
        public event Action ShowMe;
        CoreWebView2 core;

        const string Bridge = @"(function(){
  if(!window.chrome||!window.chrome.webview||window.__dwBridge)return;window.__dwBridge=1;
  window.chrome.webview.addEventListener('message',function(ev){var m=ev.data;if(!m||m.type!=='dw-alerts')return;
    fetch('/api/portal?action=alerts'+(m.after?'&after='+encodeURIComponent(m.after):''),{cache:'no-store',credentials:'same-origin'})
      .then(function(r){return r.text().then(function(t){window.chrome.webview.postMessage({type:'dw-alerts',seq:m.seq,status:r.status,body:t});});})
      .catch(function(e){window.chrome.webview.postMessage({type:'dw-alerts',seq:m.seq,status:0,body:String(e&&e.message||e)});});});
  document.addEventListener('keydown',function(e){if(e.key==='F5'||((e.ctrlKey||e.metaKey)&&(e.key==='r'||e.key==='R'))){e.preventDefault();if(window.__dwReload)window.__dwReload();else location.reload();}},true);
  var css='html,body{overscroll-behavior:none}img,a,svg{-webkit-user-drag:none}';
  var add=function(){var s=document.createElement('style');s.textContent=css;document.head.appendChild(s);document.documentElement.classList.add('in-app');};
  if(document.head)add();else document.addEventListener('DOMContentLoaded',add);
})();";

        public MainWindow(Settings s)
        {
            settings = s;
            Text = baseTitle;
            MinimumSize = new Size(Art.S(1000), Art.S(640));
            BackColor = Color.FromArgb(248, 250, 252);
            StartPosition = FormStartPosition.Manual;
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            Rectangle b = s.Bounds;
            if (b.IsEmpty || !Screen.FromRectangle(b).WorkingArea.IntersectsWith(b)) b = new Rectangle(area.X + area.Width / 10, area.Y + area.Height / 12, area.Width * 8 / 10, area.Height * 5 / 6);
            Bounds = b;
            if (s.Maximized) WindowState = FormWindowState.Maximized;

            web.Dock = DockStyle.Fill;
            web.DefaultBackgroundColor = Color.FromArgb(248, 250, 252);
            Controls.Add(web);

            cover.Dock = DockStyle.Fill; cover.BackColor = Color.FromArgb(15, 23, 42);
            coverTitle.Text = Program.AppName; coverTitle.ForeColor = Color.White; coverTitle.Font = Art.UiFont(20f, FontStyle.Bold); coverTitle.AutoSize = true;
            coverText.Text = "화면을 여는 중…"; coverText.ForeColor = Color.FromArgb(203, 213, 225); coverText.Font = Art.UiFont(11f, FontStyle.Regular); coverText.AutoSize = true; coverText.MaximumSize = new Size(Art.S(560), 0);
            retry.Text = "다시 연결"; retry.Font = Art.UiFont(10.5f, FontStyle.Regular); retry.AutoSize = true; retry.Padding = new Padding(Art.S(14), Art.S(4), Art.S(14), Art.S(4));
            retry.BackColor = Color.White; retry.FlatStyle = FlatStyle.Flat; retry.Visible = false;
            retry.Click += delegate { Reload(); };
            cover.Controls.Add(coverTitle); cover.Controls.Add(coverText); cover.Controls.Add(retry);
            cover.Resize += delegate { PlaceCover(); };
            Controls.Add(cover);
            cover.BringToFront();
            PlaceCover();
        }

        protected override void OnLoad(EventArgs e) { base.OnLoad(e); Init(); }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeMethods.ShowMeMessage && ShowMe != null) { ShowMe(); return; }
            base.WndProc(ref m);
        }

        void PlaceCover()
        {
            int cx = cover.Width / 2, y = cover.Height / 2 - Art.S(60);
            coverTitle.Location = new Point(cx - coverTitle.Width / 2, y);
            coverText.Location = new Point(cx - coverText.Width / 2, y + coverTitle.Height + Art.S(14));
            retry.Location = new Point(cx - retry.Width / 2, coverText.Bottom + Art.S(20));
        }

        void CoverMessage(string text, bool showRetry)
        {
            coverText.Text = text; retry.Visible = showRetry;
            cover.Visible = true; cover.BringToFront(); PlaceCover();
        }

        bool initStarted;
        async void Init()
        {
            if (initStarted) return;
            initStarted = true;
            string failure = null;
            try
            {
                // 화면 데이터(로그인 쿠키 등)는 OneDrive 폴더가 아니라 이 PC의 사용자 폴더에 둔다.
                var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Settings.Folder, "WebView2"));
                await web.EnsureCoreWebView2Async(env);
                core = web.CoreWebView2;
                CoreWebView2Settings cs = core.Settings;
                cs.AreDevToolsEnabled = false;
                cs.IsStatusBarEnabled = false;
                cs.IsZoomControlEnabled = false;
                cs.IsPinchZoomEnabled = false;
                cs.IsSwipeNavigationEnabled = false;
                cs.AreBrowserAcceleratorKeysEnabled = false;
                cs.IsPasswordAutosaveEnabled = false;
                cs.IsGeneralAutofillEnabled = false;
                cs.AreDefaultScriptDialogsEnabled = true;
                cs.IsBuiltInErrorPageEnabled = false;
                await core.AddScriptToExecuteOnDocumentCreatedAsync(Bridge);
                core.WebMessageReceived += OnMessage;
                core.NavigationStarting += OnNavigationStarting;
                core.NavigationCompleted += OnNavigationCompleted;
                core.NewWindowRequested += OnNewWindow;
                core.ContextMenuRequested += OnContextMenu;
                core.DownloadStarting += OnDownload;
                Home();
            }
            catch (WebView2RuntimeNotFoundException) { failure = "이 PC에 Microsoft Edge WebView2 런타임이 없습니다.\nhttps://go.microsoft.com/fwlink/p/?LinkId=2124703 에서 설치한 뒤 다시 실행하세요."; }
            catch (Exception ex) { failure = "화면 구성 요소를 시작하지 못했습니다.\n" + ex.Message; }
            if (failure != null) { PageError = failure; CoverMessage(failure, false); }
        }

        public void Home() { Go(settings.Site + "/"); }
        public void Reload() { if (core == null) return; ready = false; Go(settings.Site + "/"); }

        void Go(string url)
        {
            if (core == null) return;
            ready = false; PageError = null;
            try { core.Navigate(url); } catch (Exception ex) { PageError = ex.Message; CoverMessage("서버 주소를 확인하세요.\n" + ex.Message, true); }
        }

        bool SameSite(string url)
        {
            Uri a, b;
            if (!Uri.TryCreate(url, UriKind.Absolute, out a) || !Uri.TryCreate(settings.Site, UriKind.Absolute, out b)) return false;
            return string.Equals(a.Scheme, b.Scheme, StringComparison.OrdinalIgnoreCase) && string.Equals(a.Authority, b.Authority, StringComparison.OrdinalIgnoreCase);
        }

        void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (SameSite(e.Uri) || e.Uri.StartsWith("about:") || e.Uri.StartsWith("data:")) { ready = false; return; }
            // 배차운영센터 밖의 링크는 일반 브라우저로 연다.
            e.Cancel = true;
            OpenOutside(e.Uri);
        }

        void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (e.IsSuccess)
            {
                ready = true; PageError = null;
                cover.Visible = false;
                return;
            }
            if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
            ready = false;
            PageError = "배차운영센터 서버에 연결할 수 없습니다. (" + e.WebErrorStatus + ")";
            CoverMessage("배차운영센터 서버에 연결할 수 없습니다.\n" + settings.Site + "\n데모라면 Start-Demo가 켜져 있는지 확인하세요. 연결되면 저절로 다시 열립니다.", true);
        }

        void OnNewWindow(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            if (SameSite(e.Uri)) core.Navigate(e.Uri); else OpenOutside(e.Uri);
        }

        static readonly HashSet<string> keepMenu = new HashSet<string> { "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll", "undo", "redo", "emoji", "spellCheck" };
        void OnContextMenu(object sender, CoreWebView2ContextMenuRequestedEventArgs e)
        {
            // 브라우저 메뉴(뒤로·새로고침·인쇄·검사 등)는 빼고 잘라내기·복사·붙여넣기만 남긴다.
            IList<CoreWebView2ContextMenuItem> items = e.MenuItems;
            for (int i = items.Count - 1; i >= 0; i--)
            {
                CoreWebView2ContextMenuItem it = items[i];
                if (it.Kind == CoreWebView2ContextMenuItemKind.Separator) continue;
                if (!keepMenu.Contains(it.Name)) items.RemoveAt(i);
            }
            // 앞뒤·연속 구분선 정리
            for (int i = items.Count - 1; i >= 0; i--)
            {
                bool sep = items[i].Kind == CoreWebView2ContextMenuItemKind.Separator;
                if (sep && (i == 0 || i == items.Count - 1 || items[i - 1].Kind == CoreWebView2ContextMenuItemKind.Separator)) items.RemoveAt(i);
            }
            bool any = false;
            foreach (CoreWebView2ContextMenuItem it in items) if (it.Kind != CoreWebView2ContextMenuItemKind.Separator) any = true;
            if (!any) e.Handled = true;
        }

        void OnDownload(object sender, CoreWebView2DownloadStartingEventArgs e)
        {
            // 브라우저 다운로드 창 없이 '다운로드' 폴더에 바로 저장하고 알려 준다.
            string folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
            try { Directory.CreateDirectory(folder); } catch { folder = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments); }
            string name = Path.GetFileName(e.ResultFilePath);
            if (string.IsNullOrEmpty(name)) name = "대원물류_" + DateTime.Now.ToString("yyyyMMdd_HHmmss") + ".xlsx";
            string path = Path.Combine(folder, name);
            string stem = Path.GetFileNameWithoutExtension(name), ext = Path.GetExtension(name);
            for (int n = 2; File.Exists(path); n++) path = Path.Combine(folder, stem + " (" + n + ")" + ext);
            e.ResultFilePath = path;
            e.Handled = true;
            CoreWebView2DownloadOperation op = e.DownloadOperation;
            op.StateChanged += delegate
            {
                if (op.State == CoreWebView2DownloadState.Completed && DownloadDone != null) DownloadDone(op.ResultFilePath);
            };
        }

        void OpenOutside(string url)
        {
            try { if (url.StartsWith("http://") || url.StartsWith("https://")) Process.Start(url); } catch { }
        }

        void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (!SameSite(e.Source)) return;
            Dictionary<string, object> d = null;
            try { d = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(e.WebMessageAsJson); } catch { }
            if (d != null && WebMessage != null) WebMessage(d);
        }

        public bool Post(string json)
        {
            if (core == null || !ready) return false;
            try { core.PostWebMessageAsJson(json); return true; } catch { return false; }
        }

        public async void OpenOrder(string id)
        {
            if (core == null) return;
            string safe = new JavaScriptSerializer().Serialize(id);
            string r = "0";
            // 화면을 새로 불러오지 않고 그 자리에서 오더를 연다(로그인 전이면 로그인 뒤 열림).
            try { if (ready) r = await core.ExecuteScriptAsync("(function(){if(window.__dwOpen){window.__dwOpen(" + safe + ");return 1}return 0})()"); } catch { r = "0"; }
            if (r != "1") Go(settings.Site + "/?order=" + Uri.EscapeDataString(id));
        }

        public async void RefreshList()
        {
            if (core == null || !ready) return;
            try { await core.ExecuteScriptAsync("window.__dwRefresh&&window.__dwRefresh()"); } catch { }
        }

        public void SetUnread(int n)
        {
            string t = n > 0 ? baseTitle + " · 확인 안 한 알림 " + n + "건" : baseTitle;
            if (Text != t) Text = t;
        }

        public void Flash()
        {
            if (!IsHandleCreated || (Visible && Form.ActiveForm == this)) return;
            try
            {
                var fi = new NativeMethods.FLASHWINFO();
                fi.cbSize = (uint)System.Runtime.InteropServices.Marshal.SizeOf(fi);
                fi.hwnd = Handle; fi.dwFlags = 3 | 12; fi.uCount = 0; fi.dwTimeout = 0; // 작업 표시줄 깜빡임, 창을 볼 때까지
                NativeMethods.FlashWindowEx(ref fi);
            }
            catch { }
        }

        public void Remember()
        {
            if (WindowState == FormWindowState.Minimized) { settings.Bounds = RestoreBounds; settings.Save(); return; }
            settings.Maximized = WindowState == FormWindowState.Maximized;
            settings.Bounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            settings.Save();
        }
    }

    // ---------- 서버 주소 ----------
    class ServerForm : Form
    {
        readonly TextBox url = new TextBox();
        readonly CheckBox auto = new CheckBox();
        readonly Settings settings;

        public ServerForm(Settings s, bool first)
        {
            settings = s;
            Text = Program.AppName + " - 서버 주소";
            FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false; MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen; TopMost = true;
            Font = Art.UiFont(10f, FontStyle.Regular);
            AutoScaleMode = AutoScaleMode.None;
            AutoSize = true; AutoSizeMode = AutoSizeMode.GrowAndShrink;
            int w = Art.S(420);
            var box = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Padding = new Padding(Art.S(16)) };
            box.Controls.Add(Line(first ? "배차운영센터 서버 주소를 확인하세요. 로그인은 다음 화면에서 합니다." : "서버 주소를 바꾸면 그 서버로 다시 연결합니다.", w));
            box.Controls.Add(Line("서버 주소 (운영 https://daewon-dispatch.vercel.app · 데모 http://localhost:4188)", w));
            url.Width = w; url.Text = s.Url; url.Margin = new Padding(0, Art.S(2), 0, 0);
            box.Controls.Add(url);
            auto.Text = "Windows 시작 시 자동 실행(알림을 놓치지 않게 켜 두기를 권합니다)"; auto.AutoSize = true; auto.Checked = first || Settings.AutoStart;
            auto.Margin = new Padding(0, Art.S(12), 0, Art.S(12));
            box.Controls.Add(auto);
            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, MinimumSize = new Size(w, 0), Margin = new Padding(0) };
            var cancel = new Button { Text = "취소", AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Padding = new Padding(Art.S(12), Art.S(4), Art.S(12), Art.S(4)), DialogResult = DialogResult.Cancel };
            var ok = new Button { Text = first ? "시작" : "저장", AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Padding = new Padding(Art.S(16), Art.S(4), Art.S(16), Art.S(4)) };
            ok.Click += delegate
            {
                if (url.Text.Trim().Length == 0) { url.Focus(); return; }
                settings.Url = url.Text.Trim();
                try { Settings.AutoStart = auto.Checked; } catch { }
                DialogResult = DialogResult.OK; Close();
            };
            buttons.Controls.Add(cancel); buttons.Controls.Add(ok);
            box.Controls.Add(buttons);
            Controls.Add(box);
            AcceptButton = ok; CancelButton = cancel;
        }

        static Label Line(string text, int w)
        {
            return new Label { Text = text, AutoSize = true, MaximumSize = new Size(w, 0), Margin = new Padding(0, Art.S(8), 0, Art.S(2)) };
        }
    }

    // ---------- 알림 데이터 ----------
    class AlertEvent
    {
        public string Id, Kind, OrderId, CompanyId, Actor, ByRole, Title, Body, Url;
        public bool ByMe, Urgent;
        public DateTime Received = DateTime.Now;
    }

    class Feed
    {
        public string Cursor;
        public bool More;
        public List<AlertEvent> Events = new List<AlertEvent>();

        public static Feed From(Dictionary<string, object> d, string site)
        {
            var feed = new Feed();
            feed.Cursor = Convert.ToString(d["cursor"]);
            object more; feed.More = d.TryGetValue("more", out more) && more is bool && (bool)more;
            object list;
            if (d.TryGetValue("events", out list) && list is System.Collections.ArrayList)
            {
                foreach (object o in (System.Collections.ArrayList)list)
                {
                    var x = o as Dictionary<string, object>;
                    if (x == null) continue;
                    var e = new AlertEvent();
                    e.Id = S(x, "id"); e.Kind = S(x, "kind"); e.OrderId = S(x, "orderId"); e.CompanyId = S(x, "companyId");
                    e.Actor = S(x, "actor"); e.ByRole = S(x, "byRole"); e.Title = S(x, "title"); e.Body = S(x, "body");
                    e.Url = site + S(x, "url");
                    object b; e.ByMe = x.TryGetValue("byMe", out b) && b is bool && (bool)b;
                    e.Urgent = x.TryGetValue("urgent", out b) && b is bool && (bool)b;
                    feed.Events.Add(e);
                }
            }
            return feed;
        }

        static string S(Dictionary<string, object> d, string k) { object v; return d.TryGetValue(k, out v) && v != null ? v.ToString() : ""; }
    }

    class SeenSet
    {
        readonly HashSet<string> set = new HashSet<string>();
        readonly Queue<string> order = new Queue<string>();
        public bool Add(string id)
        {
            if (string.IsNullOrEmpty(id) || !set.Add(id)) return false;
            order.Enqueue(id);
            while (order.Count > 20000) set.Remove(order.Dequeue());
            return true;
        }
    }

    // ---------- 그림·소리 ----------
    static class Art
    {
        static float scale = 0;
        public static float Scale
        {
            get
            {
                if (scale == 0) { using (var b = new Bitmap(1, 1)) using (var g = Graphics.FromImage(b)) scale = Math.Max(1f, g.DpiX / 96f); }
                return scale;
            }
        }
        public static int S(int v) { return (int)Math.Round(v * Scale); }

        public static Font UiFont(float size, FontStyle style)
        {
            try { return new Font("맑은 고딕", size, style); } catch { return new Font(FontFamily.GenericSansSerif, size, style); }
        }

        public static Icon AppIcon()
        {
            try { return Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { return TrayIcon(Color.FromArgb(37, 99, 235), false); }
        }

        public static Icon TrayIcon(Color color, bool badge)
        {
            var bmp = new Bitmap(32, 32);
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (var path = Round(new Rectangle(1, 1, 30, 30), 8)) using (var b = new SolidBrush(color)) g.FillPath(b, path);
                // 종 모양
                using (var w = new SolidBrush(Color.White))
                {
                    var bell = new GraphicsPath();
                    bell.AddBezier(9, 22, 10, 18, 9, 9, 16, 8);
                    bell.AddBezier(16, 8, 23, 9, 22, 18, 23, 22);
                    bell.AddLine(23, 22, 9, 22);
                    g.FillPath(w, bell);
                    g.FillEllipse(w, 13, 22, 6, 5);
                    g.FillEllipse(w, 14, 5, 4, 4);
                }
                if (badge) using (var r = new SolidBrush(Color.FromArgb(239, 68, 68))) using (var edge = new Pen(Color.White, 2)) { g.FillEllipse(r, 19, 1, 12, 12); g.DrawEllipse(edge, 19, 1, 12, 12); }
            }
            return Icon.FromHandle(bmp.GetHicon());
        }

        public static GraphicsPath Round(Rectangle r, int radius)
        {
            var p = new GraphicsPath(); int d = radius * 2;
            p.AddArc(r.X, r.Y, d, d, 180, 90); p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90); p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure(); return p;
        }

        static SoundPlayer chime;
        public static SoundPlayer Chime { get { if (chime == null) { chime = new SoundPlayer(new MemoryStream(Wave())); chime.Load(); } return chime; } }

        // 카톡처럼 짧은 '띠링' 두 음(0.5초)을 직접 만든다.
        static byte[] Wave()
        {
            const int rate = 22050;
            double[][] notes = { new double[] { 1046.5, 0.16 }, new double[] { 1568.0, 0.34 } };
            var samples = new List<short>();
            foreach (double[] n in notes)
            {
                int count = (int)(rate * n[1]);
                for (int i = 0; i < count; i++)
                {
                    double t = (double)i / rate, env = Math.Exp(-t * 7) * Math.Min(1, i / 200.0);
                    double v = Math.Sin(2 * Math.PI * n[0] * t) * 0.8 + Math.Sin(4 * Math.PI * n[0] * t) * 0.2;
                    samples.Add((short)(v * env * 26000));
                }
            }
            var ms = new MemoryStream(); var w = new BinaryWriter(ms);
            int bytes = samples.Count * 2;
            w.Write(Encoding.ASCII.GetBytes("RIFF")); w.Write(36 + bytes); w.Write(Encoding.ASCII.GetBytes("WAVE"));
            w.Write(Encoding.ASCII.GetBytes("fmt ")); w.Write(16); w.Write((short)1); w.Write((short)1); w.Write(rate); w.Write(rate * 2); w.Write((short)2); w.Write((short)16);
            w.Write(Encoding.ASCII.GetBytes("data")); w.Write(bytes);
            foreach (short s in samples) w.Write(s);
            w.Flush(); return ms.ToArray();
        }
    }

    // ---------- 알림 팝업(카톡 알림처럼 오른쪽 아래, 확인할 때까지 남음) ----------
    class AlertPopup : Form
    {
        public static int PopupHeight { get { return Art.S(178); } }
        public readonly AlertEvent Event;
        public event EventHandler Clicked;
        string title, body, stamp;
        readonly Color accent;
        Rectangle closeBox;
        bool hoverClose, hover;

        public AlertPopup(AlertEvent e) : this(e, e.Title, e.Body, e.Urgent ? Color.FromArgb(220, 38, 38) : e.Kind == "new" ? Color.FromArgb(22, 163, 74) : Color.FromArgb(234, 88, 12)) { }

        public AlertPopup(AlertEvent e, string title, string body, Color accent)
        {
            Event = e; this.title = title; this.body = body; this.accent = accent;
            stamp = DateTime.Now.ToString("HH:mm");
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.White;
            DoubleBuffered = true;
            Cursor = Cursors.Hand;
            Size = new Size(Art.S(380), PopupHeight);
            Text = title;
            Location = new Point(-2000, -2000);
        }

        public void SetText(string t, string b) { title = t; body = b; Invalidate(); }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            // Windows 11이면 둥근 모서리와 기본 그림자를 쓴다.
            try { int round = 2; NativeMethods.DwmSetWindowAttribute(Handle, 33, ref round, 4); } catch { }
        }

        public void BringFront()
        {
            // 다른 '항상 위' 창에 가려졌어도 다시 맨 위로 (포커스는 뺏지 않음)
            NativeMethods.SetWindowPos(Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
        }

        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x00000080 | 0x00000008 | 0x08000000; // TOOLWINDOW | TOPMOST | NOACTIVATE
                cp.ClassStyle |= 0x00020000; // 그림자
                return cp;
            }
        }

        // 12/17 디자인: 배차 전표처럼 위에 종류 칩 + 고객사명, 가운데 상차 → 하차를 노선 점·선으로, 아래 일시·톤수와 입력자.
        static readonly Color Ink = Color.FromArgb(15, 23, 42), Slate = Color.FromArgb(71, 85, 105), Muted = Color.FromArgb(100, 116, 139), Rule = Color.FromArgb(226, 232, 240);

        string Chip()
        {
            if (Event == null) return accent.R > 200 ? "확인 필요" : "알림";
            if (Event.Urgent) return Event.Kind == "new" ? "긴급 신규" : "긴급 수정";
            return Event.Kind == "new" ? "신규오더" : "오더수정";
        }

        Color ChipBack()
        {
            if (accent.R > 200 && accent.G < 80) return Color.FromArgb(254, 226, 226);
            if (accent.G > 140) return Color.FromArgb(209, 250, 229);
            if (accent.R > 200) return Color.FromArgb(255, 237, 213);
            return Color.FromArgb(226, 232, 240);
        }

        Color ChipInk()
        {
            if (accent.R > 200 && accent.G < 80) return Color.FromArgb(185, 28, 28);
            if (accent.G > 140) return Color.FromArgb(4, 120, 87);
            if (accent.R > 200) return Color.FromArgb(194, 65, 12);
            return Slate;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            g.Clear(hover ? Color.FromArgb(248, 250, 252) : Color.White);
            using (var border = new Pen(Color.FromArgb(203, 213, 225))) g.DrawRectangle(border, 0, 0, Width - 1, Height - 1);
            // 위쪽 가는 색 띠: 종류를 멀리서도 구별
            using (var top = new SolidBrush(accent)) g.FillRectangle(top, 0, 0, Width, Art.S(3));

            int pad = Art.S(16), y = Art.S(14), right = Width - pad;
            var noWrap = new StringFormat { Trimming = StringTrimming.EllipsisCharacter, FormatFlags = StringFormatFlags.NoWrap };
            // 1줄: 칩 + 제목 + 시각 + 닫기
            closeBox = new Rectangle(Width - Art.S(36), Art.S(8), Art.S(28), Art.S(28));
            using (var cf = Art.UiFont(10f, FontStyle.Regular))
            using (var cb = new SolidBrush(hoverClose ? Ink : Color.FromArgb(148, 163, 184)))
            {
                if (hoverClose) using (var hb = new SolidBrush(Color.FromArgb(241, 245, 249))) using (var hp = Art.Round(closeBox, Art.S(6))) g.FillPath(hb, hp);
                g.DrawString("✕", cf, cb, closeBox, new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center });
            }
            string chip = Chip();
            float x = pad;
            using (var chipFont = Art.UiFont(8.5f, FontStyle.Bold))
            {
                SizeF cs = g.MeasureString(chip, chipFont);
                var chipRect = new Rectangle(pad, y + Art.S(1), (int)cs.Width + Art.S(10), Art.S(21));
                using (var cbk = new SolidBrush(ChipBack())) using (var cp = Art.Round(chipRect, Art.S(5))) g.FillPath(cbk, cp);
                using (var cink = new SolidBrush(ChipInk())) g.DrawString(chip, chipFont, cink, chipRect, new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center });
                x = chipRect.Right + Art.S(8);
            }
            using (var small = Art.UiFont(8.5f, FontStyle.Regular)) using (var mb = new SolidBrush(Muted))
            {
                SizeF ts = g.MeasureString(stamp, small);
                float tx = closeBox.Left - ts.Width - Art.S(2);
                g.DrawString(stamp, small, mb, tx, y + Art.S(3));
                using (var tf = Art.UiFont(12f, FontStyle.Bold)) using (var ib = new SolidBrush(Ink))
                    g.DrawString(Headline(), tf, ib, new RectangleF(x, y - Art.S(1), tx - x - Art.S(6), Art.S(26)), noWrap);
            }
            y += Art.S(34);
            using (var rule = new Pen(Rule)) g.DrawLine(rule, pad, y, right, y);
            y += Art.S(10);

            string meta, route, changes, by;
            Split(out meta, out route, out changes, out by);
            if (route != null)
            {
                // 노선: ○ 상차 ─ ● 하차
                string[] ends = route.Split(new[] { " → " }, 2, StringSplitOptions.None);
                int dot = Art.S(9), dx = pad + Art.S(1), lineX = dx + dot / 2, rowH = Art.S(25);
                using (var lf = Art.UiFont(10.5f, FontStyle.Bold)) using (var ink = new SolidBrush(Ink))
                using (var linePen = new Pen(Color.FromArgb(148, 163, 184), Art.S(2)))
                using (var ring = new Pen(Ink, Art.S(2))) using (var fill = new SolidBrush(accent))
                {
                    g.DrawLine(linePen, lineX, y + rowH / 2 + dot / 2, lineX, y + rowH + rowH / 2 - dot / 2);
                    g.FillEllipse(Brushes.White, dx, y + rowH / 2 - dot / 2, dot, dot);
                    g.DrawEllipse(ring, dx, y + rowH / 2 - dot / 2, dot, dot);
                    g.FillEllipse(fill, dx, y + rowH + rowH / 2 - dot / 2, dot, dot);
                    float tx = pad + Art.S(20);
                    g.DrawString(ends[0], lf, ink, new RectangleF(tx, y + Art.S(1), right - tx, rowH), noWrap);
                    g.DrawString(ends.Length > 1 ? ends[1] : "", lf, ink, new RectangleF(tx, y + rowH + Art.S(1), right - tx, rowH), noWrap);
                }
                y += rowH * 2 + Art.S(6);
            }
            using (var bf = Art.UiFont(9.5f, FontStyle.Regular))
            {
                if (meta != null) { using (var sb = new SolidBrush(Slate)) g.DrawString(meta, bf, sb, new RectangleF(pad, y, right - pad, Art.S(20)), noWrap); y += Art.S(20); }
                if (changes != null) { using (var ab = new SolidBrush(Color.FromArgb(194, 65, 12))) g.DrawString(changes, bf, ab, new RectangleF(pad, y, right - pad, Art.S(20)), noWrap); y += Art.S(20); }
                if (route == null && meta == null)
                    using (var sb = new SolidBrush(Slate)) g.DrawString(body, bf, sb, new RectangleF(pad, y, right - pad, Height - y - Art.S(28)));
            }
            using (var small = Art.UiFont(8.5f, FontStyle.Regular)) using (var mb = new SolidBrush(Muted))
            {
                string foot = Event != null ? ((by != null ? by + " · " : "") + "누르면 이 오더를 엽니다") : (Clicked != null ? "누르면 창을 엽니다" : "");
                g.DrawString(foot, small, mb, new RectangleF(pad, Height - Art.S(25), right - pad, Art.S(18)), noWrap);
            }
        }

        string Headline()
        {
            if (Event == null) return title;
            if (!string.IsNullOrEmpty(Event.CompanyId)) return Event.CompanyId;
            string t = title.Replace("[긴급] ", "");
            return t.Replace(" 신규오더", "").Replace(" 오더수정", "");
        }

        // 서버가 보낸 여러 줄 본문을 나눈다: 일시·톤수 / 상차 → 하차 / 변경: … / 입력: …
        void Split(out string meta, out string route, out string changes, out string by)
        {
            meta = route = changes = by = null;
            if (Event == null) return;
            foreach (string raw in (body ?? "").Split('\n'))
            {
                string line = raw.Trim();
                if (line.Length == 0) continue;
                if (route == null && line.Contains(" → ")) route = line;
                else if (line.StartsWith("변경:")) changes = "바뀐 항목  " + line.Substring(3).Trim();
                else if (line.StartsWith("입력:")) by = line.Substring(3).Trim() + " 입력";
                else if (meta == null) meta = line;
            }
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            bool h = closeBox.Contains(e.Location);
            if (h != hoverClose || !hover) { hoverClose = h; hover = true; Invalidate(); }
            base.OnMouseMove(e);
        }
        protected override void OnMouseLeave(EventArgs e) { hover = hoverClose = false; Invalidate(); base.OnMouseLeave(e); }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (e.Button != MouseButtons.Left) return;
            bool open = !closeBox.Contains(e.Location);
            Close();
            if (open && Clicked != null) Clicked(this, EventArgs.Empty);
        }
    }

    static class NativeMethods
    {
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();
        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        static extern int RegisterWindowMessage(string name);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern bool PostMessage(IntPtr hWnd, int msg, IntPtr w, IntPtr l);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern bool FlashWindowEx(ref FLASHWINFO info);
        [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        public struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }

        static int showMe;
        /// <summary>두 번째로 실행하면 이미 켜진 창을 앞으로 부르는 신호.</summary>
        public static int ShowMeMessage { get { if (showMe == 0) { try { showMe = RegisterWindowMessage("DaewonDispatchShowMe"); } catch { showMe = 0x8000 + 0x2f1; } } return showMe; } }
    }

    // ---------- 최근 알림 기록 ----------
    class HistoryForm : Form
    {
        readonly ListView list = new ListView();
        readonly Action<AlertEvent> open;

        public HistoryForm(Action<AlertEvent> open)
        {
            this.open = open;
            Text = Program.AppName + " - 최근 알림 기록 (두 번 누르면 해당 오더 열기)";
            Size = new Size(Art.S(760), Art.S(460));
            StartPosition = FormStartPosition.CenterScreen;
            Font = Art.UiFont(9.5f, FontStyle.Regular);
            list.Dock = DockStyle.Fill; list.View = View.Details; list.FullRowSelect = true; list.GridLines = true;
            list.Columns.Add("받은 시각", Art.S(90)); list.Columns.Add("알림", Art.S(200)); list.Columns.Add("내용", Art.S(440));
            list.DoubleClick += delegate { if (list.SelectedItems.Count > 0) this.open((AlertEvent)list.SelectedItems[0].Tag); };
            Controls.Add(list);
        }

        public void Fill(List<AlertEvent> items)
        {
            list.BeginUpdate();
            list.Items.Clear();
            foreach (AlertEvent e in items)
            {
                var row = new ListViewItem(e.Received.ToString("MM/dd HH:mm"));
                row.SubItems.Add(e.Title); row.SubItems.Add(e.Body.Replace("\n", " · ")); row.Tag = e;
                list.Items.Add(row);
            }
            list.EndUpdate();
        }
    }

}
