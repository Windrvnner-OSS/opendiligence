# Does the folder picker, with the flags Rune gives it, move the process into the folder?
Add-Type -TypeDefinition @"
using System; using System.IO; using System.Threading; using System.Runtime.InteropServices;
public static class Pick {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class Dlg {}
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileDialog {
    [PreserveSig] int Show(IntPtr h); void SetFileTypes(uint c, IntPtr p); void SetFileTypeIndex(uint i); void GetFileTypeIndex(out uint i);
    void Advise(IntPtr p, out uint c); void Unadvise(uint c); void SetOptions(uint f); void GetOptions(out uint f);
    void SetDefaultFolder(IShellItem i); void SetFolder(IShellItem i); void GetFolder(out IShellItem i); void GetCurrentSelection(out IShellItem i);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string s); void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string s);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string s); void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string s);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string s); void GetResult(out IShellItem i);
  }
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem { void BindToHandler(IntPtr a, ref Guid b, ref Guid c, out IntPtr d); void GetParent(out IShellItem p); void GetDisplayName(uint n, [MarshalAs(UnmanagedType.LPWStr)] out string s); }
  [DllImport("shell32", CharSet=CharSet.Unicode, PreserveSig=false)] static extern void SHCreateItemFromParsingName(string p, IntPtr b, ref Guid g, out IShellItem i);
  [DllImport("user32", CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string c, string t);
  [DllImport("user32")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static void Run(string start, string deal, bool pick, uint extra) {
    var t = new Thread(() => {
      var d = (IFileDialog)new Dlg(); uint f; d.GetOptions(out f); Console.WriteLine("DLG default flags 0x" + f.ToString("x"));
      d.SetOptions(f | 0x40u | (pick ? 0x20u : 0u) | 0x02000000u | extra);
      var g = typeof(IShellItem).GUID; IShellItem s; SHCreateItemFromParsingName(start, IntPtr.Zero, ref g, out s); d.SetFolder(s);
      d.SetTitle("probe-dialog"); d.SetFileName(deal);
      new Thread(() => { for (int i = 0; i < 40; i++) { Thread.Sleep(500); var w = FindWindow(null, "probe-dialog"); if (w != IntPtr.Zero) { Thread.Sleep(1500); PostMessage(w, 0x111, (IntPtr)1, IntPtr.Zero); Thread.Sleep(3000); if (FindWindow(null, "probe-dialog") != IntPtr.Zero) PostMessage(w, 0x111, (IntPtr)2, IntPtr.Zero); return; } } }) { IsBackground = true }.Start();
      var hr = d.Show(IntPtr.Zero); string n = "-"; if (hr == 0) { IShellItem r; d.GetResult(out r); r.GetDisplayName(0x80058000, out n); }
      Console.WriteLine("DLG pick=" + pick + " extra=0x" + extra.ToString("x") + " hr=0x" + hr.ToString("x") + " result=" + n + " cwd=" + Environment.CurrentDirectory);
      try { Directory.Move(deal, deal + "-1"); Directory.Move(deal + "-1", deal); Console.WriteLine("DLG rename ok"); } catch (Exception e) { Console.WriteLine("DLG rename failed: " + e.Message); }
    }); t.SetApartmentState(ApartmentState.STA); t.Start(); if (!t.Join(60000)) Console.WriteLine("DLG timed out");
  }
}
"@
$base = Join-Path $env:RUNNER_TEMP "dlg"; $deal = Join-Path $base "Deals"
New-Item -ItemType Directory -Force (Join-Path $deal "VDR") | Out-Null
foreach ($extra in 0, 8) { [Environment]::CurrentDirectory = $env:USERPROFILE; [Pick]::Run($base, $deal, $true, $extra) }
