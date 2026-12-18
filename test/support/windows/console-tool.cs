// Looks at the console of another process, or presses a key in it, as a person at its window would.
//   console-tool <pid> list        prints the id of every process that the console belongs to.
//   console-tool <pid> ctrl-c      sends Ctrl-C to all of them.
//   console-tool <pid> ctrl-break  sends Ctrl-Break to all of them.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

static class ConsoleTool
{
    delegate bool Handler(uint signal);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AttachConsole(uint processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetConsoleCtrlHandler(Handler handler, bool add);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GenerateConsoleCtrlEvent(uint signal, uint processGroup);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint GetConsoleProcessList(uint[] ids, uint length);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint exitCode);

    // Kept in a field, so that it is not collected while the system may still call it.
    static readonly Handler Ignore = signal => true;

    static void Check(bool succeeded)
    {
        if (!succeeded) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    static int Main(string[] args)
    {
        // Opened before the console changes, because it belongs to the test that started this.
        TextWriter output = new StreamWriter(Console.OpenStandardOutput());
        FreeConsole();
        Check(AttachConsole(uint.Parse(args[0])));
        if (args[1] == "list")
        {
            uint[] ids = new uint[64];
            uint count = GetConsoleProcessList(ids, (uint)ids.Length);
            Check(count > 0 && count <= ids.Length);
            uint self = (uint)Process.GetCurrentProcess().Id;
            for (uint n = 0; n < count; n += 1) if (ids[n] != self) output.WriteLine(ids[n]);
            output.Flush();
            return 0;
        }
        // It belongs to the console as well now, so the key must not end it before it is done.
        Check(SetConsoleCtrlHandler(Ignore, true));
        Check(GenerateConsoleCtrlEvent(args[1] == "ctrl-break" ? 1u : 0u, 0));
        // The system calls the handler on a thread of its own at some later moment. When .NET is
        // already shutting down by then, the call crashes it. So it ends here without a shutdown.
        Check(TerminateProcess(GetCurrentProcess(), 0));
        return 0;
    }
}
