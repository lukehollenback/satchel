// Stands in for 7-Zip on Windows, which cannot start a script as a program. It does what the
// script in `archives.ts` does, with the same files beside it.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;

static class FakeSevenZip
{
    static int Main(string[] args)
    {
        string self = Assembly.GetExecutingAssembly().Location;
        File.AppendAllText(self + ".calls", string.Join(" ", args) + "\n");
        File.WriteAllText(self + ".pid", Process.GetCurrentProcess().Id.ToString());
        try
        {
            using (Stream output = Console.OpenStandardOutput())
            using (Stream content = File.OpenRead(self + "." + args[0]))
            {
                content.CopyTo(output);
                output.Flush();
                if (args[0] == File.ReadAllText(self + ".stall")) Thread.Sleep(60000);
            }
        }
        catch (IOException)
        {
            // Nobody reads the output any more, which ends the script as well.
            return 1;
        }
        return args[0] == "x" ? int.Parse(File.ReadAllText(self + ".exit")) : 0;
    }
}
