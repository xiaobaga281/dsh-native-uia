# YuPing full-screen / multi-monitor capture helper (one-shot, no daemon).
# Emits exactly one JSON line on stdout:
#   {"ok":true,"path":"...","width":W,"height":H,"imageWidth":IW,"imageHeight":IH,
#    "monitor":"all","bounds":{"x":X,"y":Y,"w":W,"h":H},"monitors":[{"index":0,"primary":true,"bounds":{...}}]}
# Failure: {"ok":false,"error":"..."} and exit code 1.
#
# Usage:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File screen-capture.ps1 `
#     -Out C:\path\shot.png -Monitor all -MaxDim 2560
#
# -Monitor: "all" (virtual-screen union of every display, negative origins supported),
#           "primary" (PrimaryScreen bounds), or a 1-based screen index (1..N; 0 also means
#           the first screen). Layer order is the desktop composite, exactly what is visible.
# -MaxDim:  longest output edge in pixels (256..7680). Never upscales.

param(
  [string]$Out = '',
  [string]$Monitor = 'all',
  [int]$MaxDim = 2560
)

$ErrorActionPreference = 'Stop'

# Node decodes this helper's stdout as UTF-8. Force the console encoding so an -Out path that
# contains non-ASCII characters survives the pipe (best effort: no console handle in some hosts).
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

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

try {
  if ([string]::IsNullOrWhiteSpace($Out)) { throw 'Out is required (-Out <png path>)' }
  if ($MaxDim -lt 256 -or $MaxDim -gt 7680) { throw "MaxDim out of range 256..7680: $MaxDim" }
  $monitorArg = ([string]$Monitor).Trim().ToLowerInvariant()
  if ($monitorArg -eq '') { $monitorArg = 'all' }

  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing

  if (-not ('YuPingNative.Dpi' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace YuPingNative {
  public static class Dpi {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetProcessDPIAware();
  }
}
'@
  }
  try { [void][YuPingNative.Dpi]::SetProcessDPIAware() } catch { }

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
      throw "Monitor must be 'all', 'primary' or a 1-based screen index: $Monitor"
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
    if ($longest -gt $MaxDim) {
      $scale = [double]$MaxDim / [double]$longest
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

    $outPath = [System.IO.Path]::GetFullPath($Out)
    $parent = [System.IO.Path]::GetDirectoryName($outPath)
    if ($parent -and -not [System.IO.Directory]::Exists($parent)) {
      [void][System.IO.Directory]::CreateDirectory($parent)
    }

    $finalBitmap.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)

    $payload = [ordered]@{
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
    Write-Output ($payload | ConvertTo-Json -Compress -Depth 8)
    exit 0
  } finally {
    if ($null -ne $scaledBitmap) { $scaledBitmap.Dispose() }
    $bitmap.Dispose()
  }
} catch {
  Write-Failure $_.Exception.Message
}
