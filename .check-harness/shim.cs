using System;
using System.IO;
using System.Diagnostics;
using System.Linq;

class AgentShim {
  static string QuoteArg(string a) {
    if (a == null) return "\"\"";
    string escaped = a.Replace("\\", "\\\\").Replace("\"", "\\\"");
    return "\"" + escaped + "\"";
  }

  static int Main(string[] args) {
    var me = Process.GetCurrentProcess();
    var path = me.MainModule.FileName;
    var dir = Path.GetDirectoryName(path);
#if AGENT_CODEX
    string runner = "run-codex.exe";
    string script = "standin-codex.mjs";
#elif AGENT_CLAUDE
    string runner = "run-claude.exe";
    string script = "standin-claude.mjs";
#else
    string runner = "run-agy.exe";
    string script = "standin-agy.mjs";
#endif
    var argList = "\"" + Path.Combine(dir, script) + "\"" + (args.Length > 0 ? " " + string.Join(" ", args.Select(QuoteArg)) : "");
    var start = new ProcessStartInfo(Path.Combine(dir, runner), argList);
    start.UseShellExecute = false;
    start.EnvironmentVariables["CHECK_AGENT_EXE"] = path;
    start.EnvironmentVariables["CHECK_AGENT_PID"] = me.Id.ToString();
    using (var p = Process.Start(start)) {
      p.WaitForExit();
      return p.ExitCode;
    }
  }
}
