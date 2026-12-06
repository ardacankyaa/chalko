[CmdletBinding()]
param([switch] $Preview)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

public static class ChalkoTempCleanup {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, IntPtr security,
        FileMode mode, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, out long data, uint size);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref byte delete, uint size);

    [DllImport("advapi32.dll")]
    static extern uint GetSecurityInfo(SafeFileHandle file, int type, uint flags, out IntPtr owner,
        IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);

    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr memory);

    public static SafeFileHandle Pin(string path, bool directory, bool delete) {
        const uint readAttributes = 0x80, readData = 1, deleteAccess = 0x10000, readControl = 0x20000;
        const uint backupSemantics = 0x02000000, openReparsePoint = 0x00200000;
        // Omitting FileShare.Delete prevents rename or replacement while this handle is held.
        var file = CreateFile(path, readAttributes | readControl | (directory ? 0 : readData) | (delete ? deleteAccess : 0),
            directory ? FileShare.ReadWrite : FileShare.Read, IntPtr.Zero, FileMode.Open,
            backupSemantics | openReparsePoint, IntPtr.Zero);
        if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            long tagInfo;
            const int fileAttributeTagInfo = 9;
            if (!GetFileInformationByHandleEx(file, fileAttributeTagInfo, out tagInfo, 8))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            var attributes = (FileAttributes)(int)tagInfo;
            if ((attributes & FileAttributes.ReparsePoint) != 0 ||
                ((attributes & FileAttributes.Directory) != 0) != directory)
                throw new IOException("The cleanup entry is a reparse point or has an unexpected type.");
            return file;
        } catch {
            file.Dispose();
            throw;
        }
    }

    public static bool OwnedBy(SafeFileHandle file, SecurityIdentifier expected) {
        const int fileObject = 1;
        const uint ownerInfo = 1;
        IntPtr owner, descriptor;
        uint result = GetSecurityInfo(file, fileObject, ownerInfo, out owner,
            IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out descriptor);
        if (result != 0) throw new Win32Exception((int)result);
        try { return owner != IntPtr.Zero && expected.Equals(new SecurityIdentifier(owner)); }
        finally { LocalFree(descriptor); }
    }

    static byte[] ReadSmallFile(SafeFileHandle file) {
        using (var borrowed = new SafeFileHandle(file.DangerousGetHandle(), false))
        using (var input = new FileStream(borrowed, FileAccess.Read)) {
            if (input.Length > 1024 * 1024) return new byte[0];
            var bytes = new byte[input.Length];
            int offset = 0;
            while (offset < bytes.Length) {
                int count = input.Read(bytes, offset, bytes.Length - offset);
                if (count == 0) return new byte[0];
                offset += count;
            }
            return bytes;
        }
    }

    public static bool Matches(SafeFileHandle file, string expected, int imageSize, int moduleOffset) {
        var bytes = ReadSmallFile(file);
        if (bytes.Length == 0) return false;
        if (imageSize != 0) {
            if (bytes.Length != imageSize) return false;
            Array.Clear(bytes, 136, 4);
            Array.Clear(bytes, moduleOffset, 16);
        }
        using (var hash = SHA256.Create()) {
            return BitConverter.ToString(hash.ComputeHash(bytes))
                .Replace("-", "").Equals(expected, StringComparison.OrdinalIgnoreCase);
        }
    }

    public static void Delete(SafeFileHandle file) {
        const int fileDispositionInfo = 4;
        byte delete = 1;
        if (!SetFileInformationByHandle(file, fileDispositionInfo, ref delete, 1))
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }
}
'@

# An idle legacy process retains its launcher path for its entire lifetime.
# Folders from a previous Windows boot cannot belong to a live legacy host.
$before = [DateTime]::MinValue
try {
    $boot = (Get-CimInstance -ClassName Win32_OperatingSystem).LastBootUpTime
    if ($null -ne $boot) { $before = $boot.ToUniversalTime().AddSeconds(-1) }
} catch {
    # With no reliable boot boundary, retain every ordinary candidate.
}

$report = [ordered]@{
    matched = 0; removed = 0; eligible = 0; inUseOrRecent = 0; unsafe = 0; failed = 0; partial = 0; notRemoved = 0
    bootTimeAvailable = $before -ne [DateTime]::MinValue
}
# Historical Framework csc builds of windows-job.cs. Image hashes exclude the
# compiler-generated PE timestamp and CLR module GUID, as the live cache does.
$legacyIdentities = @{
    'c753b6c8d2bd' = @{
        source = 'c753b6c8d2bde26b332a1ea57ee476e6fe535483860ed84c5b362081a0a26b14'
        image = 'eee9c234aee53bc96ec1f9a091d1262dc99d1f8eadfb526cf968f44652ebb4f4'
        size = 9728; moduleOffset = 6836
    }
    '05f669d44dc9' = @{
        source = '05f669d44dc94873554fe1a713b94a089dcbc143caaf7842323952424c1e40c6'
        image = 'f68c1e97adf541e3ad25582bd21463889884ada06753f371f57228c0153a2fe0'
        size = 9728; moduleOffset = 6828
    }
    'dd5a1f49d192' = @{
        source = 'dd5a1f49d192c7101713b4ecd39f1472bafdbb42708995cfe481c5695b1c5b5f'
        image = '947409a126420a516544e0e9925f44fbd722ba6762603bcf8af047fa8d27022a'
        size = 8704; moduleOffset = 5900
    }
    '9dee2deb1d74' = @{
        source = '9dee2deb1d74a0a38ce14bf120b7f470f2583b0d44af76f752cc4cc722e9d3ec'
        image = '727b9471b60804b4501f9da4028545050795e9518cf191ac320249cbfc413c24'
        size = 8192; moduleOffset = 5212
    }
}
function Remove-LegacyDirectory($root) {
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($entry in (Get-ChildItem -LiteralPath $root -Force -Directory -Filter 'chalko-job-*')) {
        if ($entry.Name -cnotmatch '\Achalko-job-[0-9a-f]{12}-[A-Za-z0-9]{6}\z') { continue }
        $report.matched++
        $pin = $null
        $sourcePin = $null
        $imagePin = $null
        $deletionStarted = $false
        try {
            if ($entry.Parent.FullName -ine $root -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                $report.unsafe++
                continue
            }
            $pin = [ChalkoTempCleanup]::Pin($entry.FullName, $true, (-not $Preview))
            $entry.Refresh()
            if ($entry.CreationTimeUtc -ge $before -or $entry.LastWriteTimeUtc -ge $before) {
                $report.inUseOrRecent++
                continue
            }
            $children = @(Get-ChildItem -LiteralPath $entry.FullName -Force)
            $unexpected = @($children | Where-Object {
                $_.PSIsContainer -or $_.Name -cnotin @('launcher.cs', 'launcher.exe') -or
                ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
            })
            $source = $children | Where-Object Name -CEQ 'launcher.cs'
            $identity = $legacyIdentities[$entry.Name.Substring(11, 12)]
            if ($unexpected.Count -gt 0 -or $null -eq $source -or $null -eq $identity -or
                -not [ChalkoTempCleanup]::OwnedBy($pin, $owner)) {
                $report.unsafe++
                continue
            }
            $sourcePin = [ChalkoTempCleanup]::Pin($source.FullName, $false, (-not $Preview))
            if (-not [ChalkoTempCleanup]::Matches($sourcePin, $identity.source, 0, 0)) {
                $report.unsafe++
                continue
            }
            $image = $children | Where-Object Name -CEQ 'launcher.exe'
            if ($null -ne $image) {
                $imagePin = [ChalkoTempCleanup]::Pin($image.FullName, $false, (-not $Preview))
                if (-not [ChalkoTempCleanup]::Matches($imagePin, $identity.image, $identity.size, $identity.moduleOffset)) {
                    $report.unsafe++
                    continue
                }
            }
            $report.eligible++
            if ($Preview) { continue }

            # Both files are pinned and checked before deletion. A mapped
            # executable can block deletion before the source is touched.
            if ($null -ne $imagePin) {
                [ChalkoTempCleanup]::Delete($imagePin)
                $deletionStarted = $true
                $imagePin.Dispose()
                $imagePin = $null
            }
            [ChalkoTempCleanup]::Delete($sourcePin)
            $deletionStarted = $true
            $sourcePin.Dispose()
            $sourcePin = $null
            [ChalkoTempCleanup]::Delete($pin)
            $pin.Dispose()
            $pin = $null
            if (Get-ChildItem -LiteralPath $root -Filter $entry.Name -Force) {
                throw 'The directory is still present after the Windows delete request.'
            }
            $report.removed++
        } catch {
            $report.failed++
            if ($deletionStarted) { $report.partial++ }
            Write-Verbose ($entry.Name + ': ' + $_.Exception.Message)
        } finally {
            if ($null -ne $imagePin) { $imagePin.Dispose() }
            if ($null -ne $sourcePin) { $sourcePin.Dispose() }
            if ($null -ne $pin) { $pin.Dispose() }
        }
    }
}

# Match the legacy Node launcher: Windows os.tmpdir() uses TEMP before TMP.
$temp = $env:TEMP
if (-not $temp) { $temp = $env:TMP }
if (-not $temp) { throw 'Set TEMP or TMP to an absolute Windows temporary directory.' }
$fullTemp = [IO.Path]::GetFullPath($temp)
if ($temp -ine $fullTemp -and $temp.TrimEnd('\') -ine $fullTemp.TrimEnd('\')) {
    throw 'The Windows temporary directory must use an absolute, normalized path.'
}
$root = $fullTemp
$volume = [IO.Path]::GetPathRoot($root)
if ($root.Length -gt $volume.Length) { $root = $root.TrimEnd('\') }
$ancestors = [Collections.Generic.Stack[string]]::new()
for ($directory = [IO.DirectoryInfo]::new($root); $null -ne $directory; $directory = $directory.Parent) {
    $ancestors.Push($directory.FullName)
}
$pins = [Collections.Generic.Stack[IDisposable]]::new()
try {
    foreach ($path in $ancestors) { $pins.Push([ChalkoTempCleanup]::Pin($path, $true, $false)) }
    Remove-LegacyDirectory $root
} finally {
    while ($pins.Count -gt 0) { $pins.Pop().Dispose() }
}
$report.notRemoved = $report.matched - $report.removed
$report | ConvertTo-Json -Compress
