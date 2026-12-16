# dsh-computer.ps1 - Windows keyboard / mouse / screenshot helper for dsh-bridge-to-world.
# ASCII-only on purpose: Windows PowerShell 5.1 parses BOM-less files as ANSI.
# Protocol: stdin one JSON request line, stdout one JSON response line.
# Request examples:
#   {"action":"windows"}
#   {"action":"type","text":"hello","hwnd":123,"delayMs":12}
#   {"action":"key","keys":"ctrl+s","hwnd":123}
#   {"action":"click","x":100,"y":200,"button":"left","count":1,"hwnd":123}
#   {"action":"scroll","x":500,"y":500,"amount":-3,"hwnd":123}
#   {"action":"drag","fromX":10,"fromY":20,"toX":300,"toY":400,"button":"left","durationMs":400,"hwnd":123}
#   {"action":"move","x":100,"y":100}
#   {"action":"screenshot","hwnd":123,"path":"C:\\tmp\\a.png"}
#   {"action":"foreground","hwnd":123}
# Coordinates are SCREEN PHYSICAL pixels (the process switches itself to
# Per-Monitor-V2 DPI awareness before doing anything, so 125%/150% scaling
# does not distort GetSystemMetrics / GetWindowRect / SetCursorPos).

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Drawing | Out-Null

$src = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class DshComputer
{
    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT
    {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT
    {
        public int X;
        public int Y;
    }

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")]
    static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")]
    static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("kernel32.dll")]
    static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")]
    static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll")]
    static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")]
    public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")]
    public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("winmm.dll")]
    static extern uint timeBeginPeriod(uint uPeriod);
    [DllImport("winmm.dll")]
    static extern uint timeEndPeriod(uint uPeriod);

    const uint INPUT_MOUSE = 0;
    const uint INPUT_KEYBOARD = 1;
    const uint MOUSEEVENTF_MOVE = 0x0001;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;

    const int VK_SHIFT = 0x10;
    const int VK_CONTROL = 0x11;
    const int VK_MENU = 0x12;
    const int VK_LWIN = 0x5B;

    static IntPtr fgBefore = IntPtr.Zero;
    static bool fgChanged = false;

    static void Setup()
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
        try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch { }
    }

    static string Esc(string s)
    {
        if (s == null) return "";
        return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n").Replace("\t", "\\t");
    }

    static string Fail(string code, string detail)
    {
        return "{\"ok\":false,\"code\":\"" + Esc(code) + "\",\"error\":\"" + Esc(detail) + "\"}";
    }

    static INPUT KeyInput(int vk, bool up)
    {
        INPUT input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.U.ki.wVk = (ushort)vk;
        input.U.ki.wScan = 0;
        input.U.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0u;
        input.U.ki.time = 0;
        input.U.ki.dwExtraInfo = UIntPtr.Zero;
        return input;
    }

    static INPUT UnicodeInput(char c, bool up)
    {
        INPUT input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.U.ki.wVk = 0;
        input.U.ki.wScan = c;
        input.U.ki.dwFlags = KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0u);
        input.U.ki.time = 0;
        input.U.ki.dwExtraInfo = UIntPtr.Zero;
        return input;
    }

    static INPUT MouseInput(uint flags, int dx, int dy, uint data)
    {
        INPUT input = new INPUT();
        input.type = INPUT_MOUSE;
        input.U.mi.dx = dx;
        input.U.mi.dy = dy;
        input.U.mi.mouseData = data;
        input.U.mi.dwFlags = flags;
        input.U.mi.time = 0;
        input.U.mi.dwExtraInfo = UIntPtr.Zero;
        return input;
    }

    static bool SendAll(INPUT[] arr)
    {
        if (arr.Length == 0) return true;
        uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
        return sent == (uint)arr.Length;
    }

    static int Norm(int value, int origin, int size)
    {
        if (size <= 1) return 0;
        long n = ((long)value - (long)origin) * 65535L / ((long)size - 1L);
        if (n < 0L) n = 0L;
        if (n > 65535L) n = 65535L;
        return (int)n;
    }

    static bool BringToFront(int hwnd, out string why)
    {
        why = "";
        if (hwnd == 0) return true;
        IntPtr target = new IntPtr(hwnd);
        fgBefore = GetForegroundWindow();
        if (fgBefore == target)
        {
            fgChanged = false;
            return true;
        }
        fgChanged = true;
        uint curThread = GetCurrentThreadId();
        uint dummyPid = 0;
        uint prevThread = 0;
        if (fgBefore != IntPtr.Zero) prevThread = GetWindowThreadProcessId(fgBefore, out dummyPid);
        if (IsIconic(target)) ShowWindow(target, 9);
        if (prevThread != 0 && prevThread != curThread) AttachThreadInput(curThread, prevThread, true);
        bool raised = SetForegroundWindow(target);
        if (!raised)
        {
            // Windows foreground lock: a bare Alt tap gives the system the "user input"
            // signal it wants before another process may take the foreground. Without it,
            // SetForegroundWindow silently returns false for windows owned by other apps.
            keybd_event(0x12, 0, 0, UIntPtr.Zero);
            raised = SetForegroundWindow(target);
            keybd_event(0x12, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        }
        if (prevThread != 0 && prevThread != curThread) AttachThreadInput(curThread, prevThread, false);
        Thread.Sleep(90);
        if (GetForegroundWindow() != target)
        {
            why = "target did not become foreground (app may be elevated or input is locked)";
            return false;
        }
        return true;
    }

    static bool RestoreForeground()
    {
        if (!fgChanged) return true;
        fgChanged = false;
        if (fgBefore == IntPtr.Zero) return true;
        uint curThread = GetCurrentThreadId();
        uint dummyPid = 0;
        uint prevThread = GetWindowThreadProcessId(fgBefore, out dummyPid);
        if (prevThread != 0 && prevThread != curThread) AttachThreadInput(curThread, prevThread, true);
        bool ok = SetForegroundWindow(fgBefore);
        if (prevThread != 0 && prevThread != curThread) AttachThreadInput(curThread, prevThread, false);
        return ok;
    }

    static string Finish(string okJson)
    {
        bool restored = true;
        try { restored = RestoreForeground(); } catch { }
        if (okJson.EndsWith("}"))
        {
            return okJson.Substring(0, okJson.Length - 1) + ",\"foregroundRestored\":" + (restored ? "true" : "false") + "}";
        }
        return okJson;
    }

    public static string TypeText(string text, int delayMs, int hwnd)
    {
        int sent = 0;
        string err = "";
        try
        {
            Setup();
            timeBeginPeriod(1);
            string why = "";
            if (hwnd != 0 && !BringToFront(hwnd, out why))
            {
                err = "foreground_unavailable: " + why;
            }
            else
            {
                for (int i = 0; i < text.Length; i++)
                {
                    char c = text[i];
                    if (c == '\r')
                    {
                        if (i + 1 < text.Length && text[i + 1] == '\n') i++;
                        SendAll(new INPUT[] { KeyInput(0x0D, false), KeyInput(0x0D, true) });
                        sent += 2;
                    }
                    else if (c == '\n')
                    {
                        SendAll(new INPUT[] { KeyInput(0x0D, false), KeyInput(0x0D, true) });
                        sent += 2;
                    }
                    else if (c == '\t')
                    {
                        SendAll(new INPUT[] { KeyInput(0x09, false), KeyInput(0x09, true) });
                        sent += 2;
                    }
                    else
                    {
                        SendAll(new INPUT[] { UnicodeInput(c, false), UnicodeInput(c, true) });
                        sent += 2;
                    }
                    if (delayMs > 0) Thread.Sleep(delayMs);
                }
            }
        }
        catch (Exception ex)
        {
            err = ex.GetType().Name + ": " + ex.Message;
        }
        finally
        {
            try { timeEndPeriod(1); } catch { }
        }
        if (err.Length > 0) return Finish(Fail("type_failed", err));
        return Finish("{\"ok\":true,\"action\":\"type\",\"sent\":" + sent + ",\"chars\":" + text.Length + "}");
    }

    static int VkOf(string key)
    {
        string k = (key == null ? "" : key.Trim().ToLowerInvariant());
        if (k == "ctrl" || k == "control") return VK_CONTROL;
        if (k == "shift") return VK_SHIFT;
        if (k == "alt" || k == "option") return VK_MENU;
        if (k == "win" || k == "cmd" || k == "command" || k == "meta" || k == "super") return VK_LWIN;
        if (k == "enter" || k == "return") return 0x0D;
        if (k == "tab") return 0x09;
        if (k == "esc" || k == "escape") return 0x1B;
        if (k == "space") return 0x20;
        if (k == "backspace" || k == "bksp" || k == "back") return 0x08;
        if (k == "delete" || k == "del") return 0x2E;
        if (k == "insert" || k == "ins") return 0x2D;
        if (k == "home") return 0x24;
        if (k == "end") return 0x23;
        if (k == "pageup" || k == "pgup") return 0x21;
        if (k == "pagedown" || k == "pgdn") return 0x22;
        if (k == "up" || k == "arrowup") return 0x26;
        if (k == "down" || k == "arrowdown") return 0x28;
        if (k == "left" || k == "arrowleft") return 0x25;
        if (k == "right" || k == "arrowright") return 0x27;
        if (k == "printscreen" || k == "prtsc") return 0x2C;
        if (k == "capslock") return 0x14;
        if (k == "plus" || k == "equal") return 0xBB;
        if (k == "minus") return 0xBD;
        if (k == "comma") return 0xBC;
        if (k == "period") return 0xBE;
        if (k == "slash") return 0xBF;
        if (k == "backslash") return 0xDC;
        if (k == "semicolon") return 0xBA;
        if (k == "quote") return 0xDE;
        if (k == "bracketleft") return 0xDB;
        if (k == "bracketright") return 0xDD;
        if (k == "grave" || k == "backquote") return 0xC0;
        if (k.Length >= 2 && k[0] == 'f')
        {
            int n = 0;
            if (int.TryParse(k.Substring(1), out n) && n >= 1 && n <= 24) return 0x6F + n;
        }
        if (k.Length == 1)
        {
            char c = k[0];
            if (c >= 'a' && c <= 'z') return 0x41 + (c - 'a');
            if (c >= 'A' && c <= 'Z') return 0x41 + (c - 'A');
            if (c >= '0' && c <= '9') return 0x30 + (c - '0');
        }
        return 0;
    }

    public static string PressKey(string combo, int hwnd)
    {
        int sent = 0;
        string err = "";
        try
        {
            Setup();
            string raw = (combo == null ? "" : combo.Trim());
            if (raw.Length == 0) return Finish(Fail("bad_combo", "empty key combo"));
            string[] parts = raw.Split('+');
            List<string> tokens = new List<string>();
            for (int i = 0; i < parts.Length; i++)
            {
                string t = parts[i].Trim().ToLowerInvariant();
                if (t.Length == 0)
                {
                    if (i == parts.Length - 1) t = "plus";
                    else continue;
                }
                tokens.Add(t);
            }
            List<int> mods = new List<int>();
            int main = 0;
            string bad = "";
            for (int i = 0; i < tokens.Count; i++)
            {
                int vk = VkOf(tokens[i]);
                if (vk == 0) { bad = tokens[i]; break; }
                if (vk == VK_CONTROL || vk == VK_SHIFT || vk == VK_MENU || vk == VK_LWIN)
                {
                    if (!mods.Contains(vk)) mods.Add(vk);
                }
                else
                {
                    main = vk;
                }
            }
            if (bad.Length > 0) return Finish(Fail("unknown_key", "unknown key token: " + bad));
            if (main == 0)
            {
                if (mods.Count == 0) return Finish(Fail("bad_combo", "no key found in combo: " + raw));
                main = mods[mods.Count - 1];
                mods.RemoveAt(mods.Count - 1);
            }
            string why = "";
            if (hwnd != 0 && !BringToFront(hwnd, out why))
            {
                err = "foreground_unavailable: " + why;
            }
            else
            {
                List<int> held = new List<int>();
                for (int i = 0; i < mods.Count; i++)
                {
                    if ((GetAsyncKeyState(mods[i]) & 0x8000) != 0) continue;
                    SendAll(new INPUT[] { KeyInput(mods[i], false) });
                    held.Add(mods[i]);
                    sent += 1;
                    Thread.Sleep(20);
                }
                SendAll(new INPUT[] { KeyInput(main, false), KeyInput(main, true) });
                sent += 2;
                Thread.Sleep(20);
                for (int i = held.Count - 1; i >= 0; i--)
                {
                    SendAll(new INPUT[] { KeyInput(held[i], true) });
                    sent += 1;
                }
            }
        }
        catch (Exception ex)
        {
            err = ex.GetType().Name + ": " + ex.Message;
        }
        if (err.Length > 0) return Finish(Fail("key_failed", err));
        return Finish("{\"ok\":true,\"action\":\"key\",\"sent\":" + sent + "}");
    }

    public static string Click(int x, int y, string button, int count, int hwnd)
    {
        int sent = 0;
        string err = "";
        string b = (button == null ? "left" : button.Trim().ToLowerInvariant());
        try
        {
            Setup();
            if (count < 1) count = 1;
            if (count > 3) count = 3;
            uint down = MOUSEEVENTF_LEFTDOWN;
            uint up = MOUSEEVENTF_LEFTUP;
            if (b == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
            else if (b == "middle" || b == "mid") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
            string why = "";
            if (hwnd != 0 && !BringToFront(hwnd, out why))
            {
                err = "foreground_unavailable: " + why;
            }
            else
            {
                SetCursorPos(x, y);
                Thread.Sleep(30);
                for (int i = 0; i < count; i++)
                {
                    SendAll(new INPUT[] { MouseInput(down, 0, 0, 0) });
                    sent += 1;
                    Thread.Sleep(20);
                    SendAll(new INPUT[] { MouseInput(up, 0, 0, 0) });
                    sent += 1;
                    if (i + 1 < count) Thread.Sleep(50);
                }
            }
        }
        catch (Exception ex)
        {
            err = ex.GetType().Name + ": " + ex.Message;
        }
        if (err.Length > 0) return Finish(Fail("click_failed", err));
        return Finish("{\"ok\":true,\"action\":\"click\",\"sent\":" + sent + ",\"x\":" + x + ",\"y\":" + y + ",\"count\":" + count + ",\"button\":\"" + Esc(b) + "\"}");
    }

    public static string Scroll(int x, int y, int amount, int hwnd)
    {
        int sent = 0;
        string err = "";
        try
        {
            Setup();
            string why = "";
            if (hwnd != 0 && !BringToFront(hwnd, out why))
            {
                err = "foreground_unavailable: " + why;
            }
            else
            {
                SetCursorPos(x, y);
                Thread.Sleep(30);
                int delta = amount * 120;
                uint data = unchecked((uint)delta);
                SendAll(new INPUT[] { MouseInput(MOUSEEVENTF_WHEEL, 0, 0, data) });
                sent += 1;
            }
        }
        catch (Exception ex)
        {
            err = ex.GetType().Name + ": " + ex.Message;
        }
        if (err.Length > 0) return Finish(Fail("scroll_failed", err));
        return Finish("{\"ok\":true,\"action\":\"scroll\",\"sent\":" + sent + ",\"amount\":" + amount + "}");
    }

    public static string Move(int x, int y)
    {
        try
        {
            Setup();
            bool ok = SetCursorPos(x, y);
            if (!ok) return Finish(Fail("move_failed", "SetCursorPos returned false"));
        }
        catch (Exception ex)
        {
            return Finish(Fail("move_failed", ex.GetType().Name + ": " + ex.Message));
        }
        return Finish("{\"ok\":true,\"action\":\"move\",\"x\":" + x + ",\"y\":" + y + "}");
    }

    public static string Drag(int fromX, int fromY, int toX, int toY, string button, int durationMs, int hwnd)
    {
        int sent = 0;
        string err = "";
        string fgWhy = "";
        bool buttonDown = false;
        try
        {
            Setup();
            timeBeginPeriod(1);
            string b = (button == null ? "left" : button.Trim().ToLowerInvariant());
            uint down = MOUSEEVENTF_LEFTDOWN;
            uint up = MOUSEEVENTF_LEFTUP;
            if (b == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
            else if (b == "middle" || b == "mid") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
            if (durationMs < 0) durationMs = 0;
            if (durationMs > 10000) durationMs = 10000;
            if (hwnd != 0 && !BringToFront(hwnd, out fgWhy))
            {
                err = "foreground_unavailable: " + fgWhy;
            }
            else
            {
                int vx = GetSystemMetrics(76);
                int vy = GetSystemMetrics(77);
                int vw = GetSystemMetrics(78);
                int vh = GetSystemMetrics(79);
                if (vw <= 1 || vh <= 1) err = "bad_virtual_desk: virtual screen metrics unavailable";
                else
                {
                    SetCursorPos(fromX, fromY);
                    sent += SendAll(new INPUT[] { MouseInput(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, Norm(fromX, vx, vw), Norm(fromY, vy, vh), 0) }) ? 1 : 0;
                    Thread.Sleep(40);
                    SendAll(new INPUT[] { MouseInput(down, 0, 0, 0) });
                    sent += 1;
                    buttonDown = true;
                    Thread.Sleep(80);
                    int steps = 20;
                    if (durationMs > 0 && durationMs < 400) steps = 10;
                    int sleepPer = durationMs > 0 ? durationMs / steps : 0;
                    for (int i = 1; i <= steps; i++)
                    {
                        int x = fromX + (int)Math.Round((double)(toX - fromX) * i / steps);
                        int y = fromY + (int)Math.Round((double)(toY - fromY) * i / steps);
                        SendAll(new INPUT[] { MouseInput(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, Norm(x, vx, vw), Norm(y, vy, vh), 0) });
                        sent += 1;
                        if (sleepPer > 0) Thread.Sleep(sleepPer);
                    }
                    Thread.Sleep(60);
                    SendAll(new INPUT[] { MouseInput(up, 0, 0, 0) });
                    sent += 1;
                    buttonDown = false;
                }
            }
        }
        catch (Exception ex)
        {
            err = ex.GetType().Name + ": " + ex.Message;
        }
        finally
        {
            if (buttonDown) { try { SendAll(new INPUT[] { MouseInput(MOUSEEVENTF_LEFTUP, 0, 0, 0) }); } catch { } }
            try { timeEndPeriod(1); } catch { }
        }
        if (err.Length > 0) return Finish(Fail("drag_failed", err));
        return Finish("{\"ok\":true,\"action\":\"drag\",\"sent\":" + sent + ",\"fromX\":" + fromX + ",\"fromY\":" + fromY + ",\"toX\":" + toX + ",\"toY\":" + toY + "}");
    }

    public static string Foreground(int hwnd)
    {
        try
        {
            Setup();
            string why = "";
            if (hwnd == 0) return Finish(Fail("bad_hwnd", "hwnd is 0"));
            if (!BringToFront(hwnd, out why)) return Finish(Fail("foreground_unavailable", why));
        }
        catch (Exception ex)
        {
            return Finish(Fail("foreground_failed", ex.GetType().Name + ": " + ex.Message));
        }
        // Explicit activation is the requested end state: do not restore the old foreground.
        fgChanged = false;
        return "{\"ok\":true,\"action\":\"foreground\",\"hwnd\":" + hwnd + "}";
    }

    static StringBuilder winJson;
    static bool winFirst;
    static IntPtr winFg;
    static int winCount;

    static bool WinEnumProc(IntPtr hWnd, IntPtr lParam)
    {
        if (winCount >= 300) return false;
        if (!IsWindowVisible(hWnd)) return true;
        StringBuilder title = new StringBuilder(512);
        GetWindowText(hWnd, title, 512);
        string t = title.ToString();
        if (t.Length == 0) return true;
        RECT r;
        if (!GetWindowRect(hWnd, out r)) return true;
        int w = r.Right - r.Left;
        int h = r.Bottom - r.Top;
        if (w <= 0 || h <= 0) return true;
        uint pid = 0;
        GetWindowThreadProcessId(hWnd, out pid);
        if (!winFirst) winJson.Append(",");
        winFirst = false;
        winCount++;
        winJson.Append("{\"hwnd\":").Append(hWnd.ToInt64())
               .Append(",\"pid\":").Append(pid)
               .Append(",\"title\":\"").Append(Esc(t)).Append("\"")
               .Append(",\"x\":").Append(r.Left)
               .Append(",\"y\":").Append(r.Top)
               .Append(",\"width\":").Append(w)
               .Append(",\"height\":").Append(h)
               .Append(",\"foreground\":").Append(hWnd == winFg ? "true" : "false")
               .Append("}");
        return true;
    }

    public static string Windows()
    {
        Setup();
        winJson = new StringBuilder();
        winFirst = true;
        winCount = 0;
        winFg = GetForegroundWindow();
        EnumWindows(WinEnumProc, IntPtr.Zero);
        return "{\"ok\":true,\"foreground\":{\"hwnd\":" + winFg.ToInt64() + "},\"windows\":[" + winJson.ToString() + "]}";
    }
}
'@

Add-Type -TypeDefinition $src -Language CSharp

# Switch this process to physical-pixel coordinates before anything else.
try { [DshComputer]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch { }

function Esc-Json([string]$s) {
    if ($null -eq $s) { return '' }
    return $s.Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n').Replace("`t", '\t')
}

function Emit([string]$json) {
    [Console]::Out.Write($json)
    [Console]::Out.Flush()
}

function Invoke-Screenshot([int]$hwnd, [string]$path) {
    try {
        if ([string]::IsNullOrWhiteSpace($path)) {
            $dir = Join-Path $env:TEMP 'dsh-computer-shots'
            if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
            $path = Join-Path $dir ('shot-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '.png')
        }
        $left = 0; $top = 0; $w = 0; $h = 0
        if ($hwnd -ne 0) {
            $rect = New-Object 'DshComputer+RECT'
            $ok = [DshComputer]::GetWindowRect([IntPtr]$hwnd, [ref]$rect)
            if (-not $ok) { return '{"ok":false,"code":"get_window_rect_failed","error":"GetWindowRect returned false"}' }
            $left = $rect.Left; $top = $rect.Top
            $w = $rect.Right - $rect.Left; $h = $rect.Bottom - $rect.Top
        } else {
            $left = [DshComputer]::GetSystemMetrics(76)
            $top = [DshComputer]::GetSystemMetrics(77)
            $w = [DshComputer]::GetSystemMetrics(78)
            $h = [DshComputer]::GetSystemMetrics(79)
        }
        if ($w -le 0 -or $h -le 0) { return '{"ok":false,"code":"bad_rect","error":"screen/window rect is empty"}' }
        $bmp = New-Object System.Drawing.Bitmap($w, $h)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $captured = $false
        if ($hwnd -ne 0) {
            $hdc = $g.GetHdc()
            try { $captured = [DshComputer]::PrintWindow([IntPtr]$hwnd, $hdc, 2) } finally { $g.ReleaseHdc($hdc) }
        }
        if (-not $captured) {
            $g.CopyFromScreen($left, $top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
        }
        $g.Dispose()
        $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
        $bmp.Dispose()
        return '{"ok":true,"action":"screenshot","path":"' + (Esc-Json $path) + '","width":' + $w + ',"height":' + $h + '}'
    } catch {
        return '{"ok":false,"code":"screenshot_failed","error":"' + (Esc-Json ([string]$_.Exception.Message)) + '"}'
    }
}

try {
    $line = [Console]::In.ReadLine()
    if ([string]::IsNullOrWhiteSpace($line)) {
        Emit '{"ok":false,"error":"empty request"}'
        exit 0
    }
    $req = $line | ConvertFrom-Json
    $action = [string]$req.action

    $hwnd = 0
    if ($null -ne $req.hwnd) { $hwnd = [int]$req.hwnd }

    switch ($action) {
        'windows' {
            Emit ([DshComputer]::Windows())
        }
        'type' {
            $text = ''
            if ($null -ne $req.text) { $text = [string]$req.text }
            $delay = 12
            if ($null -ne $req.delayMs) { $delay = [int]$req.delayMs }
            Emit ([DshComputer]::TypeText($text, $delay, $hwnd))
        }
        'key' {
            $keys = ''
            if ($null -ne $req.keys) { $keys = [string]$req.keys }
            Emit ([DshComputer]::PressKey($keys, $hwnd))
        }
        'click' {
            $x = 0; $y = 0
            if ($null -ne $req.x) { $x = [int]$req.x }
            if ($null -ne $req.y) { $y = [int]$req.y }
            $button = 'left'
            if ($null -ne $req.button) { $button = [string]$req.button }
            $count = 1
            if ($null -ne $req.count) { $count = [int]$req.count }
            Emit ([DshComputer]::Click($x, $y, $button, $count, $hwnd))
        }
        'scroll' {
            $x = 0; $y = 0
            if ($null -ne $req.x) { $x = [int]$req.x }
            if ($null -ne $req.y) { $y = [int]$req.y }
            $amount = -1
            if ($null -ne $req.amount) { $amount = [int]$req.amount }
            Emit ([DshComputer]::Scroll($x, $y, $amount, $hwnd))
        }
        'move' {
            $x = 0; $y = 0
            if ($null -ne $req.x) { $x = [int]$req.x }
            if ($null -ne $req.y) { $y = [int]$req.y }
            Emit ([DshComputer]::Move($x, $y))
        }
        'drag' {
            $fromX = 0; $fromY = 0; $toX = 0; $toY = 0
            if ($null -ne $req.fromX) { $fromX = [int]$req.fromX }
            if ($null -ne $req.fromY) { $fromY = [int]$req.fromY }
            if ($null -ne $req.toX) { $toX = [int]$req.toX }
            if ($null -ne $req.toY) { $toY = [int]$req.toY }
            $button = 'left'
            if ($null -ne $req.button) { $button = [string]$req.button }
            $durationMs = 400
            if ($null -ne $req.durationMs) { $durationMs = [int]$req.durationMs }
            Emit ([DshComputer]::Drag($fromX, $fromY, $toX, $toY, $button, $durationMs, $hwnd))
        }
        'screenshot' {
            $path = ''
            if ($null -ne $req.path) { $path = [string]$req.path }
            Emit (Invoke-Screenshot -hwnd $hwnd -path $path)
        }
        'foreground' {
            Emit ([DshComputer]::Foreground($hwnd))
        }
        default {
            Emit ('{"ok":false,"error":"unknown action: ' + (Esc-Json $action) + '"}')
        }
    }
} catch {
    $msg = [string]$_.Exception.Message
    Emit ('{"ok":false,"code":"exception","error":"' + (Esc-Json $msg) + '"}')
}
