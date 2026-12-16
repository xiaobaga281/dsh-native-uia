# YuPing full-screen / multi-monitor capture helper.
#
# Two modes share one capture primitive (Invoke-ScreenCapture):
#
# 1) one-shot (default): emits exactly one JSON line on stdout and exits.
#      {"ok":true,"path":"...","width":W,"height":H,"imageWidth":IW,"imageHeight":IH,
#       "monitor":"all","bounds":{"x":X,"y":Y,"w":W,"h":H},
#       "monitors":[{"index":0,"primary":true,"bounds":{...}}]}
#    Failure: {"ok":false,"error":"..."} and exit code 1.
#
#      powershell.exe -NoProfile -ExecutionPolicy Bypass -File screen-capture.ps1 `
#        -Out C:\path\shot.png -Monitor all -MaxDim 2560
#
# 2) resident helper (-Daemon): pays the PowerShell + WinForms + DPI startup cost once, prints
#    one ready line, then answers one request per stdin line:
#      {"ready":true}
#      request:  SCREEN|<base64(utf8 outPath)>|<monitor>|<maxDim>
#      response: the same JSON object as one-shot plus "ms" (or {"ok":false,"error":"..."})
#    "QUIT" or EOF on stdin ends the loop. The base64 field keeps non-ASCII (e.g. Chinese)
#    output paths and the "|" separator unambiguous.
#
# -Monitor: "all" (virtual-screen union of every display, negative origins supported),
#           "primary" (PrimaryScreen bounds), or a 1-based screen index (1..N; 0 also means
#           the first screen). Layer order is the desktop composite, exactly what is visible.
# -MaxDim:  longest output edge in pixels (256..7680). Never upscales.

param(
  [string]$Out = '',
  [string]$Monitor = 'all',
  [int]$MaxDim = 2560,
  [switch]$Daemon
)

$ErrorActionPreference = 'Stop'

# Node decodes this helper's stdout as UTF-8. Force the console encoding so an -Out path that
# contains non-ASCII characters survives the pipe. A BOM-less encoder is used because the
# resident (-Daemon) mode is read line-by-line as raw JSON by Node.
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

$script:NativeReady = $false

function Initialize-Native {
  if ($script:NativeReady) { return }
  # Opt into Per-Monitor V2 DPI awareness BEFORE loading System.Windows.Forms so Screen.Bounds
  # and CopyFromScreen match physical desktop pixels across mixed-DPI multi-monitor setups.
  if (-not ('YuPingNative.Dpi' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace YuPingNative {
  public static class Dpi {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetProcessDPIAware();
  }
}
'@
  }
  $dpiSet = $false
  try {
    $res = [YuPingNative.Dpi]::SetProcessDpiAwarenessContext([IntPtr](-4))
    if ($res -ne [IntPtr]::Zero) { $dpiSet = $true }
  } catch { }
  if (-not $dpiSet) {
    try { [void][YuPingNative.Dpi]::SetProcessDPIAware() } catch { }
  }
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $script:NativeReady = $true
}

function Write-DaemonLine {
  param([string]$Text)
  [Console]::Out.WriteLine($Text)
  [Console]::Out.Flush()
}

function ConvertTo-DaemonJson {
  param($Payload)
  try {
    return ($Payload | ConvertTo-Json -Compress -Depth 8)
  } catch {
    return '{"ok":false,"error":"screen capture failed"}'
  }
}

function Write-Failure {
  param([string]$Message)
  $payload = [ordered]@{ ok = $false; error = [string]$Message }
  try {
    Write-Output ($payload | ConvertTo-Json -Compress -Depth 4)
  } catch {
    Write-Output '{"ok":false,"error":"screen capture failed"}'
  }
  exit 1
}

function Invoke-ScreenCapture {
  param(
    [string]$OutPath,
    [string]$MonitorSelector,
    [int]$MaxDimPx
  )

  if ([string]::IsNullOrWhiteSpace($OutPath)) { throw 'Out is required (-Out <png path>)' }
  if ($MaxDimPx -lt 256 -or $MaxDimPx -gt 7680) { throw "MaxDim out of range 256..7680: $MaxDimPx" }
  $monitorArg = ([string]$MonitorSelector).Trim().ToLowerInvariant()
  if ($monitorArg -eq '') { $monitorArg = 'all' }

  Initialize-Native

  $screens = [System.Windows.Forms.Screen]::AllScreens
  if (-not $screens -or $screens.Count -lt 1) { throw 'no display found' }

  $monitors = New-Object System.Collections.ArrayList
  for ($i = 0; $i -lt $screens.Count; $i++) {
    $screen = $screens[$i]
    $monitorBounds = $screen.Bounds
    [void]$monitors.Add([ordered]@{
      index = [int]$i
      primary = [bool]$screen.Primary
      bounds = [ordered]@{
        x = [int]$monitorBounds.X
        y = [int]$monitorBounds.Y
        w = [int]$monitorBounds.Width
        h = [int]$monitorBounds.Height
      }
    })
  }

  if ($monitorArg -eq 'all') {
    $virtualScreen = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $originX = [int]$virtualScreen.X
    $originY = [int]$virtualScreen.Y
    $captureW = [int]$virtualScreen.Width
    $captureH = [int]$virtualScreen.Height
  } elseif ($monitorArg -eq 'primary') {
    $primaryBounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $originX = [int]$primaryBounds.X
    $originY = [int]$primaryBounds.Y
    $captureW = [int]$primaryBounds.Width
    $captureH = [int]$primaryBounds.Height
  } else {
    $requested = 0
    if (-not [int]::TryParse($monitorArg, [ref]$requested)) {
      throw "Monitor must be 'all', 'primary' or a 1-based screen index: $MonitorSelector"
    }
    $screenIndex = -1
    if ($requested -ge 1 -and $requested -le $screens.Count) { $screenIndex = $requested - 1 }
    elseif ($requested -eq 0) { $screenIndex = 0 }
    if ($screenIndex -lt 0) { throw "Monitor index out of range: $requested (available 1..$($screens.Count))" }
    $pickedBounds = $screens[$screenIndex].Bounds
    $originX = [int]$pickedBounds.X
    $originY = [int]$pickedBounds.Y
    $captureW = [int]$pickedBounds.Width
    $captureH = [int]$pickedBounds.Height
  }

  if ($captureW -le 0 -or $captureH -le 0) { throw "invalid monitor bounds: ${captureW}x${captureH}" }

  $bitmap = New-Object System.Drawing.Bitmap($captureW, $captureH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $scaledBitmap = $null
  try {
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
      $graphics.CopyFromScreen($originX, $originY, 0, 0, (New-Object System.Drawing.Size($captureW, $captureH)), [System.Drawing.CopyPixelOperation]::SourceCopy)
    } finally {
      $graphics.Dispose()
    }

    $imageW = $captureW
    $imageH = $captureH
    $longest = [Math]::Max($captureW, $captureH)
    if ($longest -gt $MaxDimPx) {
      $scale = [double]$MaxDimPx / [double]$longest
      $imageW = [int][Math]::Max(1, [Math]::Round($captureW * $scale))
      $imageH = [int][Math]::Max(1, [Math]::Round($captureH * $scale))
    }

    $finalBitmap = $bitmap
    if ($imageW -ne $captureW -or $imageH -ne $captureH) {
      $scaledBitmap = New-Object System.Drawing.Bitmap($imageW, $imageH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      $scaledGraphics = [System.Drawing.Graphics]::FromImage($scaledBitmap)
      try {
        $scaledGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $scaledGraphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $scaledGraphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $scaledGraphics.DrawImage($bitmap, 0, 0, $imageW, $imageH)
      } finally {
        $scaledGraphics.Dispose()
      }
      $finalBitmap = $scaledBitmap
    }

    $outPath = [System.IO.Path]::GetFullPath($OutPath)
    $parent = [System.IO.Path]::GetDirectoryName($outPath)
    if ($parent -and -not [System.IO.Directory]::Exists($parent)) {
      [void][System.IO.Directory]::CreateDirectory($parent)
    }

    $finalBitmap.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)

    return [ordered]@{
      ok = $true
      path = [string]$outPath
      width = [int]$captureW
      height = [int]$captureH
      imageWidth = [int]$imageW
      imageHeight = [int]$imageH
      monitor = [string]$monitorArg
      bounds = [ordered]@{
        x = [int]$originX
        y = [int]$originY
        w = [int]$captureW
        h = [int]$captureH
      }
      monitors = @($monitors)
    }
  } finally {
    if ($null -ne $scaledBitmap) { $scaledBitmap.Dispose() }
    $bitmap.Dispose()
  }
}

if ($Daemon) {
  # Warm the runtime (assemblies + DPI awareness) before announcing readiness: from here on a
  # request only pays the actual CopyFromScreen + PNG encode.
  try { Initialize-Native } catch { }
  Write-DaemonLine '{"ready":true}'

  while ($true) {
    $line = $null
    try { $line = [Console]::In.ReadLine() } catch { $line = $null }
    if ($null -eq $line) { break }
    $line = ([string]$line).Trim()
    if ($line -eq '') { continue }
    if ($line -eq 'QUIT') { break }

    $response = $null
    if (-not $line.StartsWith('SCREEN|')) {
      $response = [ordered]@{ ok = $false; error = "unsupported request: $($line.Split('|')[0])" }
    } else {
      $parts = $line.Split('|')
      if ($parts.Count -ne 4) {
        $response = [ordered]@{ ok = $false; error = 'malformed SCREEN request' }
      } else {
        try {
          $outPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($parts[1]))
          $maxDimValue = 0
          if (-not [int]::TryParse($parts[3], [ref]$maxDimValue)) {
            throw "MaxDim must be an integer: $($parts[3])"
          }
          $watch = [System.Diagnostics.Stopwatch]::StartNew()
          $response = Invoke-ScreenCapture -OutPath $outPath -MonitorSelector $parts[2] -MaxDimPx $maxDimValue
          $watch.Stop()
          $response['ms'] = [int]$watch.ElapsedMilliseconds
        } catch {
          $response = [ordered]@{ ok = $false; error = [string]$_.Exception.Message }
        }
      }
    }

    Write-DaemonLine (ConvertTo-DaemonJson $response)
  }

  exit 0
}

try {
  $payload = Invoke-ScreenCapture -OutPath $Out -MonitorSelector $Monitor -MaxDimPx $MaxDim
  Write-Output ($payload | ConvertTo-Json -Compress -Depth 8)
  exit 0
} catch {
  Write-Failure $_.Exception.Message
}
