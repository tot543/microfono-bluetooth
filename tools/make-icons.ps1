# Genera los iconos PNG de Micrófono BT (sin dependencias externas: System.Drawing)
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$iconsDir = Join-Path $root 'icons'
$toolsDir = Join-Path $root 'tools'
New-Item -ItemType Directory -Force -Path $iconsDir | Out-Null

function New-RoundedPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc(($x + $w - $d), $y, $d, $d, 270, 90)
  $p.AddArc(($x + $w - $d), ($y + $h - $d), $d, $d, 0, 90)
  $p.AddArc($x, ($y + $h - $d), $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

function Draw-MicGlyph($g, [single]$scale, [System.Drawing.Color]$color) {
  $st = $g.Save()
  $g.TranslateTransform(256, 256)
  $g.ScaleTransform($scale, $scale)
  $g.TranslateTransform(-256, -256)

  $brush = New-Object System.Drawing.SolidBrush $color
  $cap = New-RoundedPath 212 112 88 176 44
  $g.FillPath($brush, $cap)

  $pen = New-Object System.Drawing.Pen $color, 22
  $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawArc($pen, 160, 162, 192, 192, 0, 180)
  $g.DrawLine($pen, 256, 354, 256, 392)
  $g.DrawLine($pen, 200, 398, 312, 398)

  $pen.Dispose()
  $brush.Dispose()
  $cap.Dispose()
  $g.Restore($st)
}

function New-IconBitmap([bool]$rounded, [single]$scale) {
  $bmp = New-Object System.Drawing.Bitmap 512, 512, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)

  $rect = New-Object System.Drawing.Rectangle 0, 0, 512, 512
  $c1 = [System.Drawing.ColorTranslator]::FromHtml('#22d3ee')
  $c2 = [System.Drawing.ColorTranslator]::FromHtml('#6366f1')
  $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, $c1, $c2, 55.0

  if ($rounded) {
    $path = New-RoundedPath 0 0 512 512 116
    $g.FillPath($bgBrush, $path)
    $path.Dispose()
  } else {
    $g.FillRectangle($bgBrush, $rect)
  }
  $bgBrush.Dispose()

  # Brillo sutil arriba a la izquierda
  $hl = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(46, 255, 255, 255)), ([System.Drawing.Color]::FromArgb(0, 255, 255, 255)), 55.0
  $g.FillRectangle($hl, $rect)
  $hl.Dispose()

  # Sombra suave + glifo blanco
  $g.TranslateTransform(0, 7)
  Draw-MicGlyph $g $scale ([System.Drawing.Color]::FromArgb(42, 15, 23, 42))
  $g.TranslateTransform(0, -7)
  Draw-MicGlyph $g $scale ([System.Drawing.Color]::White)

  $g.Dispose()
  return $bmp
}

function Save-Resized([System.Drawing.Bitmap]$src, [int]$size, [string]$path) {
  if ($size -eq 512) {
    $src.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    return
  }
  $dst = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($dst)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.DrawImage($src, 0, 0, $size, $size)
  $g.Dispose()
  $dst.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $dst.Dispose()
}

# Icono normal (esquinas redondeadas)
$rounded = New-IconBitmap $true 1.0
Save-Resized $rounded 512 (Join-Path $iconsDir 'icon-512.png')
Save-Resized $rounded 192 (Join-Path $iconsDir 'icon-192.png')
$rounded.Dispose()

# Apple touch icon (fondo completo; iOS aplica su propia máscara)
$full = New-IconBitmap $false 1.0
Save-Resized $full 180 (Join-Path $iconsDir 'icon-180.png')
$full.Dispose()

# Maskable (fondo completo y glifo dentro de la zona segura)
$mask = New-IconBitmap $false 0.9
Save-Resized $mask 512 (Join-Path $iconsDir 'icon-maskable-512.png')
$mask.Dispose()

Write-Host 'Iconos generados en' $iconsDir
Get-ChildItem $iconsDir | Select-Object Name, Length | Format-Table -AutoSize
