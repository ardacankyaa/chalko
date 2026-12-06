// Windows 10+ validation launcher: atomic job assignment before payload runs.
// No shell. A non-inherited job handle kills all descendants when closed.
// See https://devblogs.microsoft.com/oldnewthing/20230209-00/?p=107812/
using System;
using System.Runtime.InteropServices;
using System.Text;
internal static class ChalkoJob {
 [StructLayout(LayoutKind.Sequential)] struct Basic {
  public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
  public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
  public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
 }
 [StructLayout(LayoutKind.Sequential)] struct IO { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
 [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic BasicLimitInformation;public IO IoInfo;public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct Startup {
  public uint cb;public string reserved,desktop,title;public uint x,y,xSize,ySize,xChars,yChars,fill,flags;public ushort show,reservedSize;public IntPtr reservedData,input,output,error;
 }
 [StructLayout(LayoutKind.Sequential)] struct StartupEx {public Startup startup;public IntPtr attributes;}
 [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {public IntPtr process,thread;public uint processId,threadId;}
 [StructLayout(LayoutKind.Sequential)] struct FileTime {public uint low,high;public ulong Value {get {return ((ulong)high<<32)|low;}}}
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes,string name);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref Extended info,uint length);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr previous,IntPtr returnedSize);
 [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string application,StringBuilder command,IntPtr processAttributes,IntPtr threadAttributes,bool inherit,uint flags,IntPtr environment,string directory,ref StartupEx startup,out ProcessInfo info);
 [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
 [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
 [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
 [DllImport("kernel32.dll")] static extern uint WaitForMultipleObjects(uint count,IntPtr[] handles,bool waitAll,uint timeout);
 [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
 [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access,bool inherit,uint id);
 [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process,out FileTime created,out FileTime exited,out FileTime kernel,out FileTime user);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool result);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,ref Extended info,uint length,out uint returned);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 static string Quote(string value) {
  var result=new StringBuilder("\"");int slashes=0;
  foreach(char c in value) {
   if(c=='\\'){slashes++;continue;}
   if(c=='"'){result.Append('\\',slashes*2+1);result.Append('"');slashes=0;continue;}
   result.Append('\\',slashes);slashes=0;result.Append(c);
  }
  result.Append('\\',slashes*2);result.Append('"');return result.ToString();
 }
 static ulong CreationTime(IntPtr process) {
  FileTime created,exited,kernel,user;
  if(!GetProcessTimes(process,out created,out exited,out kernel,out user))throw new Exception();
  return created.Value;
 }
 static int InspectCurrentJob() {
  bool inJob=false;
  if(!IsProcessInJob(GetCurrentProcess(),IntPtr.Zero,out inJob)) {
   Console.WriteLine("{\"inJob\":null,\"killOnJobClose\":null,\"limitFlags\":null}");
   return 0;
  }
  if(!inJob) {
   Console.WriteLine("{\"inJob\":false,\"killOnJobClose\":false,\"limitFlags\":0}");
   return 0;
  }
  var info=new Extended();uint returned=0;
  if(!QueryInformationJobObject(IntPtr.Zero,9,ref info,(uint)Marshal.SizeOf(typeof(Extended)),out returned)) {
   Console.WriteLine("{\"inJob\":true,\"killOnJobClose\":null,\"limitFlags\":null}");
   return 0;
  }
  uint flags=info.BasicLimitInformation.LimitFlags;
  bool killOnClose=(flags&0x2000u)!=0;
  Console.WriteLine("{\"inJob\":true,\"killOnJobClose\":"+(killOnClose?"true":"false")+",\"limitFlags\":"+flags+"}");
  return 0;
 }
 static int Main(string[] args) {
  if(args.Length==1&&args[0]=="--inspect-job")return InspectCurrentJob();
  IntPtr owner=IntPtr.Zero,job=IntPtr.Zero,attributes=IntPtr.Zero,jobList=IntPtr.Zero;bool initialized=false;var process=new ProcessInfo();
  try {
   long deadline;uint ownerId;
   if(args.Length<3||!long.TryParse(args[0],out deadline)||!uint.TryParse(args[1],out ownerId)||ownerId==0)throw new Exception();
   long remaining=deadline-(DateTime.UtcNow.Ticks-621355968000000000L)/10000;
   if(remaining<1)return 124;
   const uint synchronize=0x00100000,queryLimited=0x1000;
   owner=OpenProcess(synchronize|queryLimited,false,ownerId);
   // The caller created this launcher. A later process with the same PID cannot own it.
   if(owner==IntPtr.Zero||CreationTime(owner)>=CreationTime(GetCurrentProcess()))throw new Exception();
   if(WaitForSingleObject(owner,0)!=258)return 125;
   job=CreateJobObject(IntPtr.Zero,null);var limits=new Extended();limits.BasicLimitInformation.LimitFlags=0x2000;
   if(job==IntPtr.Zero||!SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(Extended))))throw new Exception();
   IntPtr size=IntPtr.Zero;InitializeProcThreadAttributeList(IntPtr.Zero,1,0,ref size);
   if(size.ToInt64()<1||size.ToInt64()>65536)throw new Exception();
   attributes=Marshal.AllocHGlobal(size);initialized=InitializeProcThreadAttributeList(attributes,1,0,ref size);
   if(!initialized)throw new Exception();
   jobList=Marshal.AllocHGlobal(IntPtr.Size);Marshal.WriteIntPtr(jobList,job);
   if(!UpdateProcThreadAttribute(attributes,0,new IntPtr(0x0002000D),jobList,new IntPtr(IntPtr.Size),IntPtr.Zero,IntPtr.Zero))throw new Exception();
   var startup=new StartupEx();startup.startup.cb=(uint)Marshal.SizeOf(typeof(StartupEx));startup.attributes=attributes;startup.startup.flags=0x100;
   startup.startup.input=GetStdHandle(-10);startup.startup.output=GetStdHandle(-11);startup.startup.error=GetStdHandle(-12);
   foreach(var handle in new[]{startup.startup.input,startup.startup.output,startup.startup.error})if(handle==IntPtr.Zero||handle==new IntPtr(-1)||!SetHandleInformation(handle,1,1))throw new Exception();
   var command=new StringBuilder();for(int i=2;i<args.Length;i++){if(i>2)command.Append(' ');command.Append(Quote(args[i]));}
   if(!CreateProcess(null,command,IntPtr.Zero,IntPtr.Zero,true,0x08080004,IntPtr.Zero,null,ref startup,out process))throw new Exception();
   remaining=deadline-(DateTime.UtcNow.Ticks-621355968000000000L)/10000;
   if(remaining<1){TerminateJobObject(job,124);return 124;}
   if(WaitForSingleObject(owner,0)!=258)return 125;
   if(ResumeThread(process.thread)==uint.MaxValue)throw new Exception();
   uint timeout=(uint)Math.Min(remaining,int.MaxValue);
   // The Job Object remains the tree boundary even without the runtime’s implicit child job.
   uint wait=WaitForMultipleObjects(2,new[]{owner,process.process},false,timeout);
   if(wait==0)return 125;
   if(wait==258){TerminateJobObject(job,124);WaitForSingleObject(process.process,1000);return 124;}
   uint code;if(wait!=1||!GetExitCodeProcess(process.process,out code))throw new Exception();
   return unchecked((int)code);
  } catch {Console.Error.WriteLine("CHALKO Windows process containment unavailable.");return 125;}
  finally {
   // The payload belongs to the job atomically; this also kills descendants of
   // a successful payload that exited without waiting for its own background work.
   if(job!=IntPtr.Zero)CloseHandle(job);
   if(owner!=IntPtr.Zero)CloseHandle(owner);
   if(process.thread!=IntPtr.Zero)CloseHandle(process.thread);
   if(process.process!=IntPtr.Zero)CloseHandle(process.process);
   if(initialized)DeleteProcThreadAttributeList(attributes);
   if(attributes!=IntPtr.Zero)Marshal.FreeHGlobal(attributes);
   if(jobList!=IntPtr.Zero)Marshal.FreeHGlobal(jobList);
  }
 }
}
