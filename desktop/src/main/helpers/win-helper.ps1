# Saydra system helper: one long-lived Windows PowerShell process.
# Reads JSON requests from stdin, one per line, and answers one JSON line each:
#   {"id":1,"cmd":"focus","before":500}  -> text of the focused input box, its selection, text before the caret
#   {"id":2,"cmd":"watch"}                -> like focus, and remembers that box for "watched"
#   {"id":3,"cmd":"watched"}              -> current text of the remembered box, focused or not
#   {"id":4,"cmd":"mute"} / "unmute" / "muted"  -> system output mute (default speakers)
# Every failure is an answer with "ok": false; the app treats this helper as best effort.

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, WindowsBase, System -TypeDefinition @'
using System;
using System.Collections;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using System.Windows.Automation.Text;

public static class ReaHelper {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [StructLayout(LayoutKind.Sequential)]
    struct LastInput { public uint size, tick; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput last);
    static bool DailyIdle() {
        var last=new LastInput {size=8};
        if (!GetLastInputInfo(ref last) || unchecked((uint)Environment.TickCount-last.tick)<350) return false;
        for(int key=1;key<255;key++) if(GetAsyncKeyState(key)<0) return false;
        return true;
    }
    static bool WaitForFocus(IntPtr hwnd) {
        for(int i=0;i<20;i++) {
            if(GetForegroundWindow()==hwnd) return true;
            System.Threading.Thread.Sleep(10);
        }
        return GetForegroundWindow()==hwnd;
    }
    // Never synthesize global keystrokes for background playback.
    // Only accept an unambiguous, enabled button in the player's own window.
    public static bool TryPlaybackButton(bool resume, bool invoke) {
        IntPtr target=IntPtr.Zero;
        int pid=0;
        foreach(var p in System.Diagnostics.Process.GetProcessesByName("ting_en")) {
            using(p) {
                var w=p.MainWindowHandle;
                if(w==IntPtr.Zero) continue;
                if(target!=IntPtr.Zero) return false;
                target=w;pid=p.Id;
            }
        }
        if(target==IntPtr.Zero || IsIconic(target)) return false;
        var root=AutomationElement.FromHandle(target);
        var filter=new AndCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Button),
            new PropertyCondition(AutomationElement.IsEnabledProperty,true),
            new PropertyCondition(AutomationElement.NameProperty,resume?"\u64ad\u653e":"\u6682\u505c"));
        var match=root.FindAll(TreeScope.Descendants,filter);
        if(match.Count!=1 || match[0].Current.ProcessId!=pid || match[0].Current.IsOffscreen) return false;
        object pattern;
        if(!match[0].TryGetCurrentPattern(InvokePattern.Pattern,out pattern)) return false;
        uint owner;
        if(GetWindowThreadProcessId(target,out owner)==0 || owner!=pid) return false;
        if(invoke)((InvokePattern)pattern).Invoke();
        return true;
    }
    public static string DailyAssist(string action) {
        IntPtr target=IntPtr.Zero;
        foreach(var process in System.Diagnostics.Process.GetProcessesByName("ting_en")) {
            using(process) {
                IntPtr window=process.MainWindowHandle;
                if(window==IntPtr.Zero) continue;
                if(target!=IntPtr.Zero) return "ambiguous";
                target=window;
            }
        }
        if(target==IntPtr.Zero) return "noWindow";
        IntPtr previous=GetForegroundWindow();
        uint owner;
        if(previous==IntPtr.Zero || GetWindowThreadProcessId(previous,out owner)==0) return "focus";
        if(!DailyIdle()) return "typing";
        if(previous==target) return Daily(action)?"sent":"focus";
        bool minimized=IsIconic(target);
        string result="focus";
        try {
            if(GetForegroundWindow()!=previous) return "focus";
            if(minimized) {
                ShowWindowAsync(target,9);
                for(int i=0;i<20 && IsIconic(target);i++) System.Threading.Thread.Sleep(10);
                if(IsIconic(target)) return "focus";
            }
            IntPtr now=GetForegroundWindow();
            if(now!=previous && now!=target) return "focus";
            if(now!=target) SetForegroundWindow(target);
            if(WaitForFocus(target)) {
                System.Threading.Thread.Sleep(65);
                if(!DailyIdle()) result="typing";
                else if(GetForegroundWindow()==target && Daily(action)) {
                    result="sent";
                    System.Threading.Thread.Sleep(105);
                }
            }
        } finally {
            uint check;
            if(GetForegroundWindow()==target && IsWindowVisible(previous) &&
               GetWindowThreadProcessId(previous,out check)!=0 && check==owner) {
                SetForegroundWindow(previous);
                if(!WaitForFocus(previous)) result="restore";
            }
            if(minimized && GetForegroundWindow()==previous && !IsIconic(target)) ShowWindowAsync(target,7);
        }
        return result;
    }
    public static bool Daily(string action) {
        byte vk;
        switch (action) {
            case "play": vk=80; break;
            case "previous": case "back": vk=37; break;
            case "next": case "forward": vk=39; break;
            case "slower": vk=189; break;
            case "faster": vk=187; break;
            case "reveal": vk=79; break;
            case "translation": vk=84; break;
            default: return false;
        }
        IntPtr hwnd=GetForegroundWindow();
        uint pid;
        if (hwnd==IntPtr.Zero || GetWindowThreadProcessId(hwnd,out pid)==0) return false;
        using(var process=System.Diagnostics.Process.GetProcessById((int)pid)) {
            if (!String.Equals(process.ProcessName,"ting_en",StringComparison.OrdinalIgnoreCase) || process.MainWindowHandle!=hwnd) return false;
        }
        foreach(int mod in new int[]{16,17,18,91,92}) if(GetAsyncKeyState(mod)<0) return false;
        bool shift=action=="back" || action=="forward";
        if(GetForegroundWindow()!=hwnd) return false;
        keybd_event(17,0,0,UIntPtr.Zero);
        if(shift) keybd_event(16,0,0,UIntPtr.Zero);
        try {
            if(GetForegroundWindow()!=hwnd) return false;
            uint ext=(vk==37||vk==39)?1u:0u;
            keybd_event(vk,0,ext,UIntPtr.Zero);
            keybd_event(vk,0,ext|2u,UIntPtr.Zero);
        } finally {
            if(shift) keybd_event(16,0,2,UIntPtr.Zero);
            keybd_event(17,0,2,UIntPtr.Zero);
        }
        return true;
    }
    const int MaxDoc = 20000;
    static AutomationElement watched;

    static int ResolveHwnd(AutomationElement el) {
        try {
            var cur = el;
            while (cur != null) {
                int h = cur.Current.NativeWindowHandle;
                if (h != 0) return h;
                cur = TreeWalker.ControlViewWalker.GetParent(cur);
            }
        } catch {}
        return 0;
    }

    static Hashtable Describe(AutomationElement el, int before) {
        var r = new Hashtable();
        if (el == null) return r;
        var cur = el.Current;
        r["pid"] = cur.ProcessId;
        int hwnd = ResolveHwnd(el);
        if (hwnd != 0) r["hwnd"] = hwnd;
        try {
            int[] rid = el.GetRuntimeId();
            if (rid != null && rid.Length > 0) r["runtimeId"] = string.Join(".", rid);
        } catch {}
        try {
            var rect = cur.BoundingRectangle;
            if (!rect.IsEmpty && !double.IsInfinity(rect.X) && !double.IsInfinity(rect.Y)) {
                r["rect"] = string.Format("{0},{1},{2},{3}", (int)Math.Round(rect.X), (int)Math.Round(rect.Y), (int)Math.Round(rect.Width), (int)Math.Round(rect.Height));
            }
        } catch {}
        r["type"] = cur.ControlType.ProgrammaticName.Replace("ControlType.", "");
        r["cls"] = cur.ClassName;
        r["password"] = cur.IsPassword;
        if (cur.IsPassword) return r;
        object p;
        if (el.TryGetCurrentPattern(TextPattern.Pattern, out p)) {
            var tp = (TextPattern)p;
            var doc = tp.DocumentRange.GetText(MaxDoc);
            if (doc != null) r["text"] = doc;
            var sel = tp.GetSelection();
            if (sel.Length > 0) {
                var s = sel[0];
                r["selection"] = s.GetText(MaxDoc);
                if (before > 0) {
                    // From the caret (start of the selection) back by `before` characters.
                    var b = s.Clone();
                    b.MoveEndpointByRange(TextPatternRangeEndpoint.End, s, TextPatternRangeEndpoint.Start);
                    b.MoveEndpointByUnit(TextPatternRangeEndpoint.Start, TextUnit.Character, -before);
                    r["before"] = b.GetText(before);
                }
            }
        } else if (el.TryGetCurrentPattern(ValuePattern.Pattern, out p)) {
            var v = ((ValuePattern)p).Current.Value;
            if (v != null) r["text"] = v.Length > MaxDoc ? v.Substring(0, MaxDoc) : v;
        }
        return r;
    }

    public static Hashtable Focus(int before, bool watch) {
        var el = AutomationElement.FocusedElement;
        if (watch) watched = el;
        return Describe(el, before);
    }

    public static Hashtable Watched() {
        if (watched == null) return new Hashtable();
        try { return Describe(watched, 0); }
        catch (ElementNotAvailableException) { watched = null; return new Hashtable(); }
    }

    // ---- Core Audio: mute of the default output device ----
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}

    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator {
        int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
    }

    [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice {
        int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    }

    [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioEndpointVolume {
        int RegisterControlChangeNotify(IntPtr notify);
        int UnregisterControlChangeNotify(IntPtr notify);
        int GetChannelCount(out uint count);
        int SetMasterVolumeLevel(float level, ref Guid context);
        int SetMasterVolumeLevelScalar(float level, ref Guid context);
        int GetMasterVolumeLevel(out float level);
        int GetMasterVolumeLevelScalar(out float level);
        int SetChannelVolumeLevel(uint channel, float level, ref Guid context);
        int SetChannelVolumeLevelScalar(uint channel, float level, ref Guid context);
        int GetChannelVolumeLevel(uint channel, out float level);
        int GetChannelVolumeLevelScalar(uint channel, out float level);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }

    static IAudioEndpointVolume Speakers() {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDevice device;
        Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(0 /* render */, 1 /* multimedia */, out device));
        var iid = typeof(IAudioEndpointVolume).GUID;
        object o;
        Marshal.ThrowExceptionForHR(device.Activate(ref iid, 23 /* CLSCTX_ALL */, IntPtr.Zero, out o));
        return (IAudioEndpointVolume)o;
    }

    public static bool IsMuted() {
        bool m;
        Marshal.ThrowExceptionForHR(Speakers().GetMute(out m));
        return m;
    }

    public static void SetMuted(bool mute) {
        var ctx = Guid.Empty;
        Marshal.ThrowExceptionForHR(Speakers().SetMute(mute, ref ctx));
    }
}
'@

# Windows media sessions are addressed by app ID. Never use GetCurrentSession:
# another app (often a browser) may own the system media keys.
function Wait-DailyOperation($operation, $resultType) {
    $method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1
    $task = $method.MakeGenericMethod($resultType).Invoke($null, @($operation))
    if (!$task.Wait(900)) { throw 'media timeout' }
    return $task.GetAwaiter().GetResult()
}

function Get-DailyPlayback {
    try {
        $path = Join-Path $env:APPDATA 'ting_en/config.json'
        $value = ([IO.File]::ReadAllText($path) | ConvertFrom-Json).isPlaying
        # The player writes strings. A PowerShell cast of "false" to bool is true.
        if ([string]$value -eq 'true') { return 'Playing' }
        if ([string]$value -eq 'false') { return 'Paused' }
    } catch {}
    return 'Unknown'
}

function Invoke-DailyMedia($action, $sessions) {
    $targets = @($sessions | Where-Object { $_.SourceAppUserModelId -eq 'ting_en.exe' })
    if (!$targets.Count) { return 'noSession' }
    if ($targets.Count -ne 1) { return 'ambiguous' }
    $player = $targets[0]
    $info = $player.GetPlaybackInfo()
    $controls = $info.Controls
    # Next/Previous on this app change articles, not sentences.
    if ($action -eq 'play') {
        $actual = Get-DailyPlayback
        if ($actual -eq 'Playing' -and $controls.IsPauseEnabled) {
            $expected = 'Paused'
            $op = $player.TryPauseAsync()
        } elseif ($actual -eq 'Paused' -and ($controls.IsPlayEnabled -or $controls.IsPlayPauseToggleEnabled)) {
            $expected = 'Playing'
            $op = $player.TryPlayAsync()
        } else { return 'busy' }
    } elseif ($action -in 'back','forward' -and $controls.IsPlaybackPositionEnabled) {
        $timeline = $player.GetTimelineProperties()
        $pos = $timeline.Position.TotalSeconds
        if ($info.PlaybackStatus -eq 'Playing') {
            $age = ([DateTimeOffset]::UtcNow - $timeline.LastUpdatedTime).TotalSeconds
            $rate = if ($null -eq $info.PlaybackRate) { 1 } else { $info.PlaybackRate }
            $pos += $age * $rate
        }
        $delta = if ($action -eq 'back') { -5 } else { 5 }
        $ticks = [TimeSpan]::FromSeconds($pos + $delta).Ticks
        if ($timeline.MaxSeekTime -le $timeline.MinSeekTime) { return 'unsupported' }
        $op = $player.TryChangePlaybackPositionAsync([Math]::Max($timeline.MinSeekTime.Ticks,[Math]::Min($timeline.MaxSeekTime.Ticks,$ticks)))
    } else { return 'unsupported' }
    if (!(Wait-DailyOperation $op ([bool]))) { return 'rejected' }
    if ($action -ne 'play') { return 'sent' }
    for ($i=0; $i -lt 10; $i++) {
        if ((Get-DailyPlayback) -eq $expected) { return 'sent' }
        Start-Sleep -Milliseconds 70
    }
    return 'unconfirmed'
}

function Invoke-DailyBackground([string]$action) {
    if (!(Get-Process -Name ting_en -ErrorAction SilentlyContinue)) { return 'closed' }
    try {
        Add-Type -AssemblyName System.Runtime.WindowsRuntime
        $type = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
        $manager = Wait-DailyOperation ($type::RequestAsync()) $type
        $sessions = $manager.GetSessions()
        $targets = @($sessions | Where-Object { $_.SourceAppUserModelId -eq 'ting_en.exe' })
        # Some Electron builds report Playing while the local player is paused.
        # In that case try a named control first and never issue a second toggle.
        if ($action -eq 'play' -and $targets.Count -le 1) {
            $actual = Get-DailyPlayback
            if ($actual -ne 'Unknown' -and (!$targets.Count -or $targets[0].GetPlaybackInfo().PlaybackStatus -ne $actual)) {
                if ([ReaHelper]::TryPlaybackButton(($actual -eq 'Paused'), $true)) {
                    for ($i=0; $i -lt 10; $i++) {
                        Start-Sleep -Milliseconds 70
                        $next = Get-DailyPlayback
                        if ($next -ne 'Unknown' -and $next -ne $actual) { return 'sent' }
                    }
                    return 'unconfirmed'
                }
            }
        }
        return Invoke-DailyMedia $action $sessions
    } catch { return 'mediaError' }
}

function Reply($obj) {
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 4))
    [Console]::Out.Flush()
}

Reply @{ ready = $true }

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break } # the app closed our stdin: exit with it
    if (-not $line.Trim()) { continue }
    $id = $null
    try {
        $req = $line | ConvertFrom-Json
        $id = $req.id
        $before = if ($req.before) { [int]$req.before } else { 0 }
        switch ($req.cmd) {
            'dailyStatus' {
                $out = @{ running = [bool](Get-Process -Name ting_en -ErrorAction SilentlyContinue); state = Get-DailyPlayback }
            }
            'dailyAssist' {
                $initial = if ($req.action -eq 'play') { Get-DailyPlayback }
                $reason = [ReaHelper]::DailyAssist([string]$req.action)
                if ($reason -eq 'sent' -and $initial -in 'Playing','Paused') {
                    $reason = 'unconfirmed'
                    for ($i=0; $i -lt 9; $i++) {
                        $observed = Get-DailyPlayback
                        if ($observed -ne 'Unknown' -and $observed -ne $initial) { $reason='sent'; break }
                        Start-Sleep -Milliseconds 60
                    }
                }
                $out = @{ accepted = ($reason -eq 'sent'); reason = $reason }
            }
            'dailyBackground' {
                $reason = Invoke-DailyBackground ([string]$req.action)
                $out = @{ accepted = ($reason -eq 'sent'); reason = $reason }
            }
            'daily' { $out = @{ accepted = [ReaHelper]::Daily([string]$req.action) } }
            'focus' { $out = [ReaHelper]::Focus($before, $false) }
            'watch' { $out = [ReaHelper]::Focus($before, $true) }
            'watched' { $out = [ReaHelper]::Watched() }
            'muted' { $out = @{ muted = [ReaHelper]::IsMuted() } }
            'mute' { [ReaHelper]::SetMuted($true); $out = @{} }
            'unmute' { [ReaHelper]::SetMuted($false); $out = @{} }
            default { throw "unknown command $($req.cmd)" }
        }
        $out['id'] = $id
        $out['ok'] = $true
        Reply $out
    } catch {
        Reply @{ id = $id; ok = $false; error = $_.Exception.Message }
    }
}
