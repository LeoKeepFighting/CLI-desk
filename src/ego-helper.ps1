# ego lite quick-look helper (Windows only).
# Opens dedicated ego windows and glues them to an anchored area of the host's client rect as
# borderless top-level overlay windows (WS_EX_TOOLWINDOW). They are NOT SetParent'd child windows:
# a cross-process WS_CHILD can never receive keyboard focus (SetFocus only works within one thread,
# and click-activation gives focus to the parent's content), so web pages inside it cannot be typed
# into. Top-level overlays keep Chromium's normal activation/focus machinery. All work happens in
# C#: PowerShell only loads the code.
#
# Protocol (one line per message, fields separated by TAB):
#   stdin : <id> <cmd> <args...>
#   stdout: <id> ok <json>   |   <id> err <message>   |   0 event <json>
# Commands:
#   find                                   list ego top-level windows (visible only)
#   findfree                               list top-level ego windows NOT claimed by quick-look, hidden included
#   open   <exe> <args>                     start ego with args, return the hwnd of the new window
#   attach <child> <parent>                 make <child> a borderless top-level overlay glued to <parent>
#   anchor <child> <right> <top> <bottom> <width>   physical px from the parent's client edges
#   show   <child> <0|1>
#   close  <child>                          WM_CLOSE (only our own dedicated windows)
#   detach <child>                          turn back into a normal top-level window
#   appcmd <child> <1|2|3>                  browser back / forward / refresh (like mouse side buttons)
#   closeall
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class EgoHost {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }

  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern IntPtr SetParent(IntPtr c, IntPtr p);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetLong(IntPtr h, int i);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetLong(IntPtr h, int i, IntPtr v);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint f);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint p);
  [DllImport("user32.dll")] static extern int MapWindowPoints(IntPtr from, IntPtr to, ref RECT r, int n);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
  [DllImport("gdi32.dll")] static extern IntPtr CreateRectRgn(int l, int t, int r, int b);
  [DllImport("user32.dll")] static extern int SetWindowRgn(IntPtr h, IntPtr rgn, bool redraw);

  const int GWL_STYLE = -16, GWL_EXSTYLE = -20;
  const long WS_CHILD = 0x40000000L, WS_POPUP = 0x80000000L, WS_CAPTION = 0x00C00000L, WS_THICKFRAME = 0x00040000L,
             WS_SYSMENU = 0x00080000L, WS_MINIMIZEBOX = 0x00020000L, WS_MAXIMIZEBOX = 0x00010000L, WS_VISIBLE = 0x10000000L,
             WS_CLIPSIBLINGS = 0x04000000L;
  const long WS_EX_APPWINDOW = 0x00040000L, WS_EX_WINDOWEDGE = 0x100L, WS_EX_DLGMODALFRAME = 0x1L, WS_EX_CLIENTEDGE = 0x200L, WS_EX_STATICEDGE = 0x20000L, WS_EX_TOOLWINDOW = 0x80L;
  const uint SWP_NOSIZE = 0x1, SWP_NOMOVE = 0x2, SWP_NOZORDER = 0x4, SWP_NOACTIVATE = 0x10, SWP_FRAMECHANGED = 0x20,
             SWP_SHOWWINDOW = 0x40, SWP_NOCOPYBITS = 0x100, SWP_NOOWNERZORDER = 0x200, SWP_ASYNCWINDOWPOS = 0x4000;
  const uint WM_CLOSE = 0x10, GW_OWNER = 4, GW_HWNDPREV = 3;
  static readonly IntPtr HWND_TOPMOST = new IntPtr(-1), HWND_NOTOPMOST = new IntPtr(-2);

  // 前台窗口是不是 ego 自己这边的（覆盖窗本身、或它拥有的右键菜单/弹窗等）：
  // 是的话不能把覆盖窗藏掉，否则菜单跟着消失
  static bool OwnedBy(IntPtr w, IntPtr top) {
    for (int i = 0; i < 8 && w != IntPtr.Zero; i++) {
      if (w == top) return true;
      w = GetWindow(w, GW_OWNER);
    }
    return false;
  }

  class Managed {
    public IntPtr hwnd, parent;
    public long style, ex;
    public bool anchored;
    public bool visible = false;       // 显示权在渲染进程（show 命令）；Follow 只在 visible 且主窗口在前台时显示
    public int right, top, bottom, width;
    public RECT last; public bool haveLast;
    public int crop = -1;            // ego 自己画在网页区域顶部的标题栏高度（-1 = 还没测）
    public int placedAt;             // 第一次摆好的时间，等布局稳定后再测标题栏
    public int rgnW, rgnH;           // 上次设置裁剪区域时的窗口大小
    public string title = "";
  }
  static readonly Dictionary<long, Managed> managed = new Dictionary<long, Managed>();
  // open 已启动、还没 attach 的窗口：findfree 不能把它们误认成别人的窗口
  static readonly HashSet<long> pending = new HashSet<long>();
  static readonly object gate = new object();
  static readonly object outLock = new object();
  static TextWriter stdout;

  static void Write(string line) { lock (outLock) { stdout.WriteLine(line); stdout.Flush(); } }
  static string Esc(string s) {
    var b = new StringBuilder();
    foreach (char c in s ?? "") {
      if (c == '"' || c == '\\') { b.Append('\\').Append(c); }
      else if (c < 0x20) { b.Append("\\u").Append(((int)c).ToString("x4")); }
      else if (c >= 0x200b && c <= 0x200f || c >= 0x2060 && c <= 0x2064 || c == 0xfeff) { } // 零宽字符（网页水印）丢掉
      else b.Append(c);
    }
    return b.ToString();
  }
  static string Title(IntPtr h) { var t = new StringBuilder(512); GetWindowText(h, t, 512); return t.ToString(); }

  // ---- 找 ego 的顶层浏览器窗口 ----
  static List<IntPtr> Find() {
    var pids = new HashSet<uint>();
    foreach (var p in Process.GetProcessesByName("ego")) pids.Add((uint)p.Id);
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!pids.Contains(pid) || !IsWindowVisible(h) || GetParent(h) != IntPtr.Zero) return true;
      var cls = new StringBuilder(256); GetClassName(h, cls, 256);
      if (cls.ToString() != "Chrome_WidgetWin_1") return true;
      if (Title(h).Length == 0) return true;
      list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  // ---- 找"无主"的 ego 顶层窗口：和 Find 一样，但不滤隐藏窗口（agent 开的任务空间窗口初始就是隐藏的）----
  static List<IntPtr> FindAll() {
    var pids = new HashSet<uint>();
    foreach (var p in Process.GetProcessesByName("ego")) pids.Add((uint)p.Id);
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!pids.Contains(pid) || GetParent(h) != IntPtr.Zero) return true;
      var cls = new StringBuilder(256); GetClassName(h, cls, 256);
      if (cls.ToString() != "Chrome_WidgetWin_1") return true;
      if (Title(h).Length == 0) return true;
      list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;
  }
  static string WinJson(IntPtr h) {
    RECT r; GetWindowRect(h, out r);
    return "{\"hwnd\":\"" + h.ToInt64() + "\",\"title\":\"" + Esc(Title(h)) + "\",\"w\":" + (r.R - r.L) + ",\"h\":" + (r.B - r.T) + "}";
  }

  // ---- 打开专用窗口：记下已有窗口，启动后找新出现的那个 ----
  static IntPtr Open(string exe, string args) {
    var before = new HashSet<long>();
    foreach (var h in Find()) before.Add(h.ToInt64());
    var psi = new ProcessStartInfo(exe, args); psi.UseShellExecute = false;
    Process.Start(psi);
    var deadline = DateTime.Now.AddSeconds(15);
    while (DateTime.Now < deadline) {
      Thread.Sleep(80);
      foreach (var h in Find()) if (!before.Contains(h.ToInt64())) { lock (gate) pending.Add(h.ToInt64()); return h; }
    }
    return IntPtr.Zero;
  }

  static void Attach(IntPtr c, IntPtr parent) {
    lock (gate) {
      Managed m;
      if (!managed.TryGetValue(c.ToInt64(), out m)) {
        m = new Managed { hwnd = c };
        if (IsZoomed(c) || IsIconic(c)) ShowWindow(c, 9);
        m.style = GetLong(c, GWL_STYLE).ToInt64();
        m.ex = GetLong(c, GWL_EXSTYLE).ToInt64();
        managed[c.ToInt64()] = m;
        pending.Remove(c.ToInt64());
      }
      m.parent = parent;
      // 覆盖式顶层窗口：去掉边框样式、加 WS_EX_TOOLWINDOW（不上任务栏、不进 Alt-Tab），
      // 但不 SetParent——跨进程 WS_CHILD 拿不到键盘焦点，网页里没法打字（见文件头注释）
      long style = (m.style & ~(WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_CHILD)) | WS_POPUP;
      long ex = (m.ex & ~(WS_EX_APPWINDOW | WS_EX_WINDOWEDGE | WS_EX_DLGMODALFRAME | WS_EX_CLIENTEDGE | WS_EX_STATICEDGE)) | WS_EX_TOOLWINDOW;
      SetLong(c, GWL_STYLE, new IntPtr(style));
      SetLong(c, GWL_EXSTYLE, new IntPtr(ex));
      SetWindowPos(c, IntPtr.Zero, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
      m.haveLast = false;
    }
  }
  static void Detach(IntPtr c) {
    lock (gate) {
      Managed m;
      if (!managed.TryGetValue(c.ToInt64(), out m)) return;
      managed.Remove(c.ToInt64());
      if (!IsWindow(c)) return;
      RECT r; GetWindowRect(c, out r);
      SetWindowRgn(c, IntPtr.Zero, true);
      SetParent(c, IntPtr.Zero);
      SetLong(c, GWL_STYLE, new IntPtr(m.style));
      SetLong(c, GWL_EXSTYLE, new IntPtr(m.ex));
      SetWindowPos(c, IntPtr.Zero, r.L, r.T, r.R - r.L, r.B - r.T, SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
    }
  }

  // ---- 测 ego 自己画在网页区域顶部的标题栏高度（WM_NCHITTEST 逐行探测），摆位时用裁剪区域裁掉 ----
  static int MeasureCaption(IntPtr h) {
    RECT r; GetWindowRect(h, out r);
    int x = r.L + (r.R - r.L) * 2 / 5;
    int max = Math.Min(160, (r.B - r.T) / 3);
    for (int dy = 0; dy < max; dy++) {
      int y = r.T + dy;
      IntPtr lp = new IntPtr(((y & 0xFFFF) << 16) | (x & 0xFFFF));
      IntPtr res;
      if (SendMessageTimeout(h, 0x84, IntPtr.Zero, lp, 2, 200, out res) == IntPtr.Zero) return 0; // WM_NCHITTEST, SMTO_ABORTIFHUNG
      if (res.ToInt64() == 1) return dy; // HTCLIENT
    }
    return 0;
  }

  // ---- z 序：把覆盖窗摆到"主窗口之上"。注意 SetWindowPos 的 hwndInsertAfter 语义是
  // "插到指定窗口之后"（枚举序自上而下 = 压在该窗口下面），实测传父窗口会把覆盖窗盖在下面。
  // 正确做法：插到"主窗口上面那个窗口"之后；主窗口已在 z 序最顶时 TOPMOST→NOTOPMOST 两步 ----
  static void PlaceZ(Managed m, int x, int y, int w, int hh, uint extra) {
    IntPtr after = GetWindow(m.parent, GW_HWNDPREV);
    if (after != IntPtr.Zero) { SetWindowPos(m.hwnd, after, x, y, w, hh, extra); return; }
    SetWindowPos(m.hwnd, HWND_TOPMOST, x, y, w, hh, extra);
    SetWindowPos(m.hwnd, HWND_NOTOPMOST, x, y, w, hh, extra | SWP_NOMOVE | SWP_NOSIZE);
  }
  static void Place(Managed m, bool force) {
    if (!m.anchored || !m.visible) return;
    RECT cr; GetClientRect(m.parent, out cr);
    RECT want; want.L = cr.R - m.right - m.width; want.T = m.top; want.R = cr.R - m.right; want.B = cr.B - m.bottom;
    if (want.R - want.L < 50 || want.B - want.T < 50) return;
    MapWindowPoints(m.parent, IntPtr.Zero, ref want, 2); // 父窗口客户区坐标 → 屏幕坐标（顶层覆盖窗）
    if (!force && m.haveLast && want.L == m.last.L && want.T == m.last.T && want.R == m.last.R && want.B == m.last.B) return;
    int crop = Math.Max(0, m.crop);
    int w = want.R - want.L, hh = want.B - want.T + crop;
    // 同步移动（去掉 ASYNCWINDOWPOS，避免异步摆位和点击命中测试打架）；z 序放到主窗口之上、不抢激活
    PlaceZ(m, want.L, want.T - crop, w, hh, SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW);
    if (crop > 0 && (w != m.rgnW || hh != m.rgnH)) { SetWindowRgn(m.hwnd, CreateRectRgn(0, crop, w, hh), true); m.rgnW = w; m.rgnH = hh; }
    if (!m.haveLast) m.placedAt = Environment.TickCount;
    m.last = want; m.haveLast = true;
  }
  // ---- 跟随：每 8ms 看一次父窗口状态，覆盖窗按锚点贴过去；主窗口不可见/最小化/不在前台时自动藏起 ----
  static void Follow() {
    int tick = 0;
    IntPtr lastFg = new IntPtr(-1);
    while (true) {
      Thread.Sleep(8);
      tick++;
      var gone = new List<long>();
      var titles = new List<Managed>();
      lock (gate) {
        IntPtr fg = GetForegroundWindow();
        bool fgChanged = fg != lastFg;
        lastFg = fg;
        foreach (var kv in managed) {
          var m = kv.Value;
          if (!IsWindow(m.hwnd)) { gone.Add(kv.Key); continue; }
          try {
            // 该显示的条件：渲染进程要它显示（show 命令）且主窗口可见、没最小化、在前台
            // （前台是覆盖窗自己或它弹出的菜单/对话框也算——用户正在里面操作时不能被藏掉）
            bool up = m.visible && IsWindowVisible(m.parent) && !IsIconic(m.parent) && (fg == m.parent || OwnedBy(fg, m.hwnd));
            if (up && !IsWindowVisible(m.hwnd)) { ShowWindow(m.hwnd, 8); Place(m, true); } // SW_SHOWNA
            else if (!up && IsWindowVisible(m.hwnd)) ShowWindow(m.hwnd, 0);
            if (up && IsWindowVisible(m.hwnd)) {
              // 主窗口刚被点击/激活会把自己插到 z 序最前、盖住覆盖窗（覆盖窗就"visible 但看不见"了）：
              // 检测到前台刚切到主窗口时，把覆盖窗重新放回主窗口之上（只动 z 序，不动位置、不抢激活）
              if (fgChanged && fg == m.parent) PlaceZ(m, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
              if (m.crop < 0 && m.anchored && m.haveLast && Environment.TickCount - m.placedAt > 250) {
                m.crop = MeasureCaption(m.hwnd);
                Place(m, true);
              } else Place(m, false);
            }
          } catch { }
          if (tick % 100 == 0) { var t = Title(m.hwnd); if (t != m.title) { m.title = t; titles.Add(m); } }
        }
        foreach (var k in gone) managed.Remove(k);
      }
      foreach (var k in gone) Write("0\tevent\t{\"type\":\"gone\",\"hwnd\":\"" + k + "\"}");
      // 标题变化（导航/换页）通知渲染进程更新标签标题
      foreach (var m in titles) Write("0\tevent\t{\"type\":\"title\",\"hwnd\":\"" + m.hwnd.ToInt64() + "\",\"title\":\"" + Esc(m.title) + "\"}");
    }
  }

  static string Handle(string[] a) {
    switch (a[1]) {
      case "find": {
        var parts = new List<string>(); foreach (var h in Find()) parts.Add(WinJson(h));
        return "[" + string.Join(",", parts) + "]";
      }
      case "findfree": {
        // 没被速览窗认领的 ego 顶层窗口（含隐藏的）：agent 用 ego-browser 开的任务空间等。
        // 自己 open 还没 attach 的在 pending 里、已认领的在 managed 里，都不会误收
        var parts = new List<string>();
        var all = FindAll();
        var dead = new List<long>();
        lock (gate) {
          foreach (var k in pending) if (!IsWindow(new IntPtr(k))) dead.Add(k);
          foreach (var k in dead) pending.Remove(k);
          foreach (var h in all) {
            long k = h.ToInt64();
            if (managed.ContainsKey(k) || pending.Contains(k)) continue;
            RECT r; GetWindowRect(h, out r);
            parts.Add("{\"hwnd\":\"" + k + "\",\"title\":\"" + Esc(Title(h)) + "\",\"w\":" + (r.R - r.L) + ",\"h\":" + (r.B - r.T) + ",\"visible\":" + (IsWindowVisible(h) ? "true" : "false") + "}");
          }
        }
        return "[" + string.Join(",", parts) + "]";
      }
      case "open": {
        var h = Open(a[2], a.Length > 3 ? a[3] : "");
        return h == IntPtr.Zero ? "null" : WinJson(h);
      }
      case "attach": {
        Attach(new IntPtr(long.Parse(a[2])), new IntPtr(long.Parse(a[3])));
        return "true";
      }
      case "anchor": {
        lock (gate) {
          Managed m;
          if (managed.TryGetValue(long.Parse(a[2]), out m)) {
            m.right = int.Parse(a[3]); m.top = int.Parse(a[4]); m.bottom = int.Parse(a[5]); m.width = int.Parse(a[6]);
            m.anchored = true; Place(m, true);
          }
        }
        return "true";
      }
      case "show": {
        lock (gate) {
          Managed m;
          if (managed.TryGetValue(long.Parse(a[2]), out m)) {
            m.visible = a[3] == "1";
            if (m.visible) { ShowWindow(m.hwnd, 8); Place(m, true); } else ShowWindow(m.hwnd, 0); // SW_SHOWNA / SW_HIDE
          }
        }
        return "true";
      }
      case "close": { PostMessage(new IntPtr(long.Parse(a[2])), WM_CLOSE, IntPtr.Zero, IntPtr.Zero); return "true"; }
      // 浏览器命令（和鼠标侧键一样）：1 后退 2 前进 3 刷新
      case "appcmd": { PostMessage(new IntPtr(long.Parse(a[2])), 0x0319, new IntPtr(long.Parse(a[2])), new IntPtr(int.Parse(a[3]) << 16)); return "true"; }
      case "detach": Detach(new IntPtr(long.Parse(a[2]))); return "true";
      case "geom": {
        var c = new IntPtr(long.Parse(a[2]));
        if (!IsWindow(c)) return "{\"exists\":false}";
        lock (gate) {
          Managed m; managed.TryGetValue(c.ToInt64(), out m);
          RECT have; GetWindowRect(c, out have);
          IntPtr parent = m != null ? m.parent : GetParent(c);
          MapWindowPoints(IntPtr.Zero, parent, ref have, 2);
          if (m != null && m.crop > 0) have.T += m.crop;
          RECT cr; GetClientRect(parent, out cr);
          string want = m != null ? "[" + (cr.R - m.right - m.width) + "," + m.top + "," + (cr.R - m.right) + "," + (cr.B - m.bottom) + "]" : "null";
          return "{\"exists\":true,\"crop\":" + (m != null ? m.crop : -1) + ",\"visible\":" + (IsWindowVisible(c) ? "true" : "false") + ",\"have\":[" + have.L + "," + have.T + "," + have.R + "," + have.B + "],\"want\":" + want + "}";
        }
      }
      case "closeall": {
        var webs = new List<IntPtr>();
        lock (gate) { foreach (var kv in managed) webs.Add(kv.Value.hwnd); managed.Clear(); pending.Clear(); }
        foreach (var h in webs) { ShowWindow(h, 0); SetParent(h, IntPtr.Zero); PostMessage(h, WM_CLOSE, IntPtr.Zero, IntPtr.Zero); }
        return "true";
      }
    }
    throw new Exception("unknown command " + a[1]);
  }

  public static void Run() {
    try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); } catch { try { SetProcessDPIAware(); } catch { } }
    timeBeginPeriod(1); // 让 4ms 的睡眠更准
    stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    var worker = new Thread(Follow); worker.IsBackground = true; worker.Start();
    Write("0\tready\t{}");
    string line;
    while ((line = stdin.ReadLine()) != null) {
      if (line.Trim().Length == 0) continue;
      var a = line.Split('\t');
      string id = a[0];
      // open 会等新窗口出现，放到后台线程，不挡住其他指令（比如拖动时的 anchor）
      if (a.Length > 1 && a[1] == "open") {
        var args = a;
        new Thread(() => { try { Write(id + "\tok\t" + Handle(args)); } catch (Exception e) { Write(id + "\terr\t" + Esc(e.Message)); } }) { IsBackground = true }.Start();
        continue;
      }
      try { Write(id + "\tok\t" + Handle(a)); }
      catch (Exception e) { Write(id + "\terr\t" + Esc(e.Message)); }
    }
  }
}
'@
[EgoHost]::Run()
