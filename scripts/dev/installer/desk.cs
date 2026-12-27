// 사용자에게 보이지 않는 별도 데스크톱을 만들어 그 안에서 프로그램을 띄우고, 거기 뜬 창의 글을 읽고 단추를 누른다(run.js 가 부린다).
// 설치 프로그램은 창을 띄우므로, 이 PC 를 쓰는 사람의 화면에 나오지 않게 하려면 이 방법뿐이다.
// 표준 입력으로 한 줄에 명령 하나(탭으로 나눈다), 답은 여러 줄 + "." 한 줄:
//   R <폴더> <명령줄>    별도 데스크톱에서 실행 → pid
//   W                    보이는 창들: pid | 클래스 | 제목 | 안의 글들
//   C <글자>             그 글자가 든 단추 누르기 → 1 또는 0
//   S <파일.png>         대화 상자를 그림으로 남기기
//   P <이름,이름…>       그 이름의 프로세스들: 이름:pid
//   L <파일> <ms>        파일을 잡고 있기: 읽을 수는 있지만 옮기거나 지울 수 없다(백신 · 백업 · 색인이 여는 방식)
//   Q                    끝
// 만들기: csc.exe(.NET Framework 4 — Windows 에 들어 있다). run.js 가 처음 한 번 한다.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class Desk {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public int pid, tid;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct RECT {
    public int left, top, right, bottom;
  }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDesktopW(string name, IntPtr dev, IntPtr mode, int flags, uint access, IntPtr sa);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr h);
  [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr d, EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr w, EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int InternalGetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  const uint BM_CLICK = 0xF5;

  static IntPtr desk;
  static string name;

  static int Run(string cwd, string cmd) {
    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.lpDesktop = "WinSta0\\" + name;
    PROCESS_INFORMATION pi;
    if (!CreateProcessW(null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, cwd, ref si, out pi)) throw new Exception("CreateProcess " + Marshal.GetLastWin32Error());
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return pi.pid;
  }

  static string TextOf(IntPtr h) {
    var s = new StringBuilder(2048);
    InternalGetWindowText(h, s, 2000);
    return s.ToString();
  }
  static string ClassOf(IntPtr h) {
    var s = new StringBuilder(128);
    GetClassNameW(h, s, 128);
    return s.ToString();
  }
  // 그 데스크톱의 보이는 창마다 fn 을 부른다. 데스크톱은 실(thread)마다 정해지므로 새 실에서 한다
  static void EachWindow(Action<IntPtr> fn) {
    var t = new Thread(() => {
      if (!SetThreadDesktop(desk)) return;
      EnumDesktopWindows(desk, (h, l) => {
        if (IsWindowVisible(h)) fn(h);
        return true;
      }, IntPtr.Zero);
    });
    t.Start();
    t.Join(8000);
  }

  static List<string> Windows() {
    var o = new List<string>();
    EachWindow((h) => {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      var parts = new List<string>();
      EnumChildWindows(h, (c, l) => {
        var x = TextOf(c);
        if (x.Length > 0) parts.Add(ClassOf(c) + "=" + x.Replace("\r", " ").Replace("\n", " "));
        return true;
      }, IntPtr.Zero);
      o.Add(pid + " | " + ClassOf(h) + " | " + TextOf(h) + " | " + string.Join(" ; ", parts.ToArray()));
    });
    return o;
  }

  static bool Click(string label) {
    bool hit = false;
    EachWindow((h) => EnumChildWindows(h, (c, l) => {
      if (!hit && ClassOf(c) == "Button" && TextOf(c).Contains(label)) hit = PostMessageW(c, BM_CLICK, IntPtr.Zero, IntPtr.Zero);
      return true;
    }, IntPtr.Zero));
    return hit;
  }

  static string Shot(string file) {
    string done = "";
    EachWindow((h) => {
      RECT r;
      GetWindowRect(h, out r);
      int w = r.right - r.left, k = r.bottom - r.top;
      if (ClassOf(h) != "#32770" || w < 50 || k < 30) return;
      using (var b = new Bitmap(w, k)) {
        using (var g = Graphics.FromImage(b)) {
          var dc = g.GetHdc();
          PrintWindow(h, dc, 2);
          g.ReleaseHdc(dc);
        }
        done = file.Replace(".png", "-" + h.ToInt64() + ".png");
        b.Save(done);
      }
    });
    return done;
  }

  static void Lock(string file, int ms) {
    var fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read);
    new Thread(() => {
      Thread.Sleep(ms);
      fs.Dispose();
    }) { IsBackground = true }.Start();
  }

  public static void Main(string[] a) {
    name = a[0];
    desk = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    if (desk == IntPtr.Zero) throw new Exception("CreateDesktop " + Marshal.GetLastWin32Error());
    var inp = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    var o = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    o.NewLine = "\n";
    o.AutoFlush = true;
    string line;
    while ((line = inp.ReadLine()) != null) {
      var f = line.Split('\t');
      try {
        if (f[0] == "R") o.WriteLine(Run(f[1], f[2]));
        else if (f[0] == "W") foreach (var w in Windows()) o.WriteLine(w);
        else if (f[0] == "C") o.WriteLine(Click(f[1]) ? "1" : "0");
        else if (f[0] == "S") o.WriteLine(Shot(f[1]));
        else if (f[0] == "P") {
          foreach (var n in f[1].Split(',')) foreach (var p in Process.GetProcessesByName(n)) {
            o.WriteLine(n + ":" + p.Id);
            p.Dispose();
          }
        } else if (f[0] == "L") {
          Lock(f[1], int.Parse(f[2]));
          o.WriteLine("locked");
        } else if (f[0] == "Q") return;
      } catch (Exception e) {
        o.WriteLine("ERR " + e.Message);
      }
      o.WriteLine(".");
    }
  }
}
