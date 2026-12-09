# Draws the app icons: a white shipping label on black, with a routing box, an orange box and a barcode.
# usage: powershell -File tools\make-icons.ps1
Add-Type -AssemblyName System.Drawing

$outDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'icons'
New-Item -ItemType Directory -Force $outDir | Out-Null

function New-Icon([int]$size, [double]$fill, [string]$name) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::None
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
    $black = [System.Drawing.Brushes]::Black
    $white = [System.Drawing.Brushes]::White
    $orange = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 106, 0))
    $g.FillRectangle($black, 0, 0, $size, $size)

    # the drawing is laid out on a 100 x 100 grid, centred, and scaled by $fill
    $u = $size * $fill / 100.0
    $ox = ($size - 100 * $u) / 2.0
    $oy = ($size - 100 * $u) / 2.0
    $box = { param($brush, $x, $y, $w, $h) $g.FillRectangle($brush, [single]($ox + $x * $u), [single]($oy + $y * $u), [single]($w * $u), [single]($h * $u)) }

    & $box $white 18 6 64 88          # the label
    & $box $black 24 12 26 16         # routing box
    & $box $orange 53 12 23 16        # the run
    & $box $black 24 34 52 4          # address lines
    & $box $black 24 42 38 4
    & $box $orange 24 52 16 16        # the stop
    & $box $black 44 52 32 4
    & $box $black 44 60 24 4
    $x = 24                           # barcode: bars and gaps in turn
    $bar = $true
    foreach ($w in 3, 1, 2, 1, 4, 1, 1, 2, 3, 1, 2, 4, 1, 2, 1, 3, 2, 1, 4, 1, 2, 2, 3, 1, 1, 2) {
        if ($x + $w -gt 76) { break }
        if ($bar) { & $box $black $x 74 $w 14 }
        $bar = -not $bar
        $x += $w
    }

    $g.Dispose()
    $path = Join-Path $outDir $name
    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    "{0}  {1} bytes" -f $name, (Get-Item $path).Length
}

New-Icon 192 1.0 'icon-192.png'
New-Icon 512 1.0 'icon-512.png'
New-Icon 512 0.72 'icon-maskable-512.png'   # the same drawing inside the safe zone of a masked icon
