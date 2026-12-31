using System;
using System.IO;
using System.Runtime.InteropServices;

class CredTool {
  private const uint CRED_TYPE_GENERIC = 1;
  private const uint CRED_PERSIST_LOCAL_MACHINE = 2;
  private const int ERROR_NOT_FOUND = 1168;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public IntPtr TargetName;
    public IntPtr Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public IntPtr TargetAlias;
    public IntPtr UserName;
  }

  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite(ref CREDENTIAL userCredential, uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDelete(string target, uint type, uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredFree")]
  private static extern void CredFree(IntPtr cred);

  private static bool Exists(string target) {
    IntPtr ptr;
    if (CredRead(target, CRED_TYPE_GENERIC, 0, out ptr)) {
      CredFree(ptr);
      return true;
    }
    return false;
  }

  static int Main(string[] args) {
    if (args.Length < 1) {
      Console.Error.WriteLine("usage: cred-tool <read|write|delete|check|holdlock> ...");
      return 2;
    }
    string cmd = args[0];
    if (cmd == "check") {
      string a = Exists("gemini:antigravity") ? "PRESENT" : "ABSENT";
      string u = Exists("gemini:antigravity-unified") ? "PRESENT" : "ABSENT";
      Console.WriteLine("antigravity=" + a + " antigravity-unified=" + u);
      return 0;
    }
    if (cmd == "read" && args.Length >= 2) {
      IntPtr ptr;
      if (!CredRead(args[1], CRED_TYPE_GENERIC, 0, out ptr)) {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_NOT_FOUND) {
          Console.Error.WriteLine("ABSENT");
          return 2;
        }
        Console.Error.WriteLine("CredReadW failed: " + err);
        return 1;
      }
      try {
        CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
        byte[] bytes = new byte[cred.CredentialBlobSize];
        if (cred.CredentialBlobSize > 0 && cred.CredentialBlob != IntPtr.Zero) {
          Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
        }
        using (Stream stdout = Console.OpenStandardOutput()) {
          stdout.Write(bytes, 0, bytes.Length);
        }
        return 0;
      } finally {
        CredFree(ptr);
      }
    }
    if (cmd == "write" && args.Length >= 4) {
      string target = args[1];
      string user = args[2];
      byte[] bytes = File.ReadAllBytes(args[3]);
      IntPtr targetPtr = Marshal.StringToCoTaskMemUni(target);
      IntPtr userPtr = Marshal.StringToCoTaskMemUni(user);
      IntPtr blobPtr = bytes.Length > 0 ? Marshal.AllocCoTaskMem(bytes.Length) : IntPtr.Zero;
      try {
        if (bytes.Length > 0) Marshal.Copy(bytes, 0, blobPtr, bytes.Length);
        CREDENTIAL cred = new CREDENTIAL();
        cred.Type = CRED_TYPE_GENERIC;
        cred.TargetName = targetPtr;
        cred.UserName = userPtr;
        cred.CredentialBlobSize = (uint)bytes.Length;
        cred.CredentialBlob = blobPtr;
        cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
        if (!CredWrite(ref cred, 0)) {
          Console.Error.WriteLine("CredWriteW failed: " + Marshal.GetLastWin32Error());
          return 1;
        }
        return 0;
      } finally {
        Marshal.FreeCoTaskMem(targetPtr);
        Marshal.FreeCoTaskMem(userPtr);
        if (blobPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(blobPtr);
      }
    }
    if (cmd == "holdlock" && args.Length >= 2) {
      string p = args[1];
      string dir = Path.GetDirectoryName(p);
      if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
      using (var fs = new FileStream(p, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.ReadWrite | FileShare.Delete)) {
        fs.Lock(0, 1);
        Console.WriteLine("LOCKED");
        Console.Out.Flush();
        Console.In.ReadLine();
        try { fs.Unlock(0, 1); } catch {}
      }
      return 0;
    }
    if (cmd == "delete" && args.Length >= 2) {
      if (!CredDelete(args[1], CRED_TYPE_GENERIC, 0)) {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_NOT_FOUND) return 0;
        Console.Error.WriteLine("CredDeleteW failed: " + err);
        return 1;
      }
      return 0;
    }
    Console.Error.WriteLine("invalid arguments");
    return 2;
  }
}
