# Draws the app icons: a parcel (a white box with a strip of tape) on the orange of a courier's vest.
# usage: powershell -File tools\make-icons.ps1
Add-Type -AssemblyName System.Drawing

$outDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'icons'
New-Item -ItemType Directory -Force $outDir | Out-Null

# $radius: corner radius of the tile on a 100 unit grid, 0 for a square that the phone cuts to its own shape
# $scale:  size of the box; smaller for a masked icon, whose edges may be cut away
function New-Icon([int]$size, [double]$radius, [double]$scale, [string]$name) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $orange = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 106, 0))
    $top = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 255, 255))
    $left = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 231, 212))
    $right = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 205, 163))
    $u = $size / 100.0

    if ($radius -gt 0) {
        $d = [single](2 * $radius * $u)
        $far = [single]($size - $d)
        $tile = New-Object System.Drawing.Drawing2D.GraphicsPath
        $tile.AddArc([single]0, [single]0, $d, $d, 180, 90)
        $tile.AddArc($far, [single]0, $d, $d, 270, 90)
        $tile.AddArc($far, $far, $d, $d, 0, 90)
        $tile.AddArc([single]0, $far, $d, $d, 90, 90)
        $tile.CloseFigure()
        $g.FillPath($orange, $tile)
        $tile.Dispose()
    } else {
        $g.FillRectangle($orange, 0, 0, $size, $size)
    }

    # the box is laid out on a 100 x 100 grid and scaled about the middle of the icon
    function Fill-Shape($brush, [double[]]$xy) {
        $pts = New-Object 'System.Drawing.PointF[]' ($xy.Length / 2)
        for ($i = 0; $i -lt $xy.Length; $i += 2) {
            $x = $size / 2.0 + ($xy[$i] - 50) * $u * $scale
            $y = $size / 2.0 + ($xy[$i + 1] - 50) * $u * $scale
            $pts[$i / 2] = New-Object System.Drawing.PointF([single]$x, [single]$y)
        }
        $g.FillPolygon($brush, $pts)
    }
    Fill-Shape $left @(23, 34.5, 50, 50, 50, 81, 23, 65.5)                                   # the side in half shade
    Fill-Shape $right @(77, 34.5, 50, 50, 50, 81, 77, 65.5)                                  # the side in shade
    Fill-Shape $top @(50, 19, 77, 34.5, 50, 50, 23, 34.5)                                    # the lid
    Fill-Shape $orange @(60.3, 24.9, 66.7, 28.6, 39.7, 44.1, 39.7, 56.6, 33.3, 52.9, 33.3, 40.4)  # tape over the edge

    $g.Dispose()
    $path = Join-Path $outDir $name
    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    "{0}  {1} bytes" -f $name, (Get-Item $path).Length
}

New-Icon 192 23 1.0 'icon-192.png'
New-Icon 512 23 1.0 'icon-512.png'
New-Icon 512 0 0.84 'icon-maskable-512.png'   # the box stays inside the safe zone of a masked icon
New-Icon 180 0 1.0 'apple-touch-icon.png'     # an iPhone rounds the corners itself and wants no transparency
