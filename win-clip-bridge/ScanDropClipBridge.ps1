# ScanDrop Windows Background Clipboard Bridge (Zero-Dependency PowerShell)
# Listens ONLY on 127.0.0.1:18899 and accepts requests strictly from authorized ScanDrop origins.
param(
  [int]$Port = 18899,
  [string[]]$AllowedOrigins = @()
)

$ErrorActionPreference = "Stop"

# Ensure STA apartment state for Windows Clipboard API
if ([System.Threading.Thread]::CurrentThread.ApartmentState -ne "STA") {
  Write-Host "[ERROR] Must run with powershell.exe -STA"
  exit 1
}

# Single-instance guard
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\ScanDropWinClipBridge_$Port", [ref]$createdNew)
if (-not $createdNew) {
  Write-Host "[INFO] ScanDrop Clipboard Bridge is already running on 127.0.0.1:$Port"
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Build origin allowlist from defaults + allowed-origins.txt + env SCANDROP_ALLOWED_ORIGINS + CLI arg
$originSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
foreach ($o in @("http://localhost:8899", "http://127.0.0.1:8899")) {
  [void]$originSet.Add($o)
}

$configFile = Join-Path $PSScriptRoot "allowed-origins.txt"
if (Test-Path -LiteralPath $configFile) {
  foreach ($rawLine in (Get-Content -LiteralPath $configFile -Encoding UTF8)) {
    $line = $rawLine.Trim().TrimEnd("/")
    if ($line -and -not $line.StartsWith("#")) {
      [void]$originSet.Add($line)
    }
  }
}

if ($env:SCANDROP_ALLOWED_ORIGINS) {
  foreach ($part in ($env:SCANDROP_ALLOWED_ORIGINS -split "[,;\r\n]+")) {
    $o = $part.Trim().TrimEnd("/")
    if ($o) { [void]$originSet.Add($o) }
  }
}

foreach ($o in $AllowedOrigins) {
  $clean = $o.Trim().TrimEnd("/")
  if ($clean) { [void]$originSet.Add($clean) }
}

$MaxBodyBytes = 25 * 1024 * 1024  # 25 MiB max image/text payload
$MaxHeaderBytes = 32 * 1024       # 32 KiB max HTTP headers

function Find-HeaderEnd([byte[]]$buf, [int]$len) {
  for ($i = 0; $i -le ($len - 4); $i++) {
    if ($buf[$i] -eq 13 -and $buf[$i + 1] -eq 10 -and $buf[$i + 2] -eq 13 -and $buf[$i + 3] -eq 10) {
      return $i
    }
  }
  return -1
}

function Send-HttpResponse($stream, [int]$statusCode, [string]$statusText, [string]$body, [string]$corsOrigin, [bool]$isPreflight = $false) {
  $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($body)
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append("HTTP/1.1 $statusCode $statusText`r`n")
  if ($corsOrigin) {
    [void]$sb.Append("Access-Control-Allow-Origin: $corsOrigin`r`n")
    [void]$sb.Append("Access-Control-Allow-Methods: GET, POST, OPTIONS`r`n")
    [void]$sb.Append("Access-Control-Allow-Headers: Content-Type, X-ScanDrop-Bridge`r`n")
    [void]$sb.Append("Access-Control-Allow-Private-Network: true`r`n")
    [void]$sb.Append("Vary: Origin`r`n")
  }
  if ($isPreflight) {
    [void]$sb.Append("Access-Control-Max-Age: 600`r`n")
  } else {
    [void]$sb.Append("Content-Type: application/json; charset=utf-8`r`n")
  }
  [void]$sb.Append("Content-Length: $($bodyBytes.Length)`r`n")
  [void]$sb.Append("Cache-Control: no-store`r`n")
  [void]$sb.Append("Connection: close`r`n`r`n")
  $hdrBytes = [System.Text.Encoding]::ASCII.GetBytes($sb.ToString())
  $stream.Write($hdrBytes, 0, $hdrBytes.Length)
  if ($bodyBytes.Length -gt 0) {
    $stream.Write($bodyBytes, 0, $bodyBytes.Length)
  }
  $stream.Flush()
}

function Set-ClipboardTextSafe([string]$text) {
  if ($null -eq $text -or $text.Length -eq 0) { return }
  [System.Windows.Forms.Clipboard]::SetDataObject($text, $true, 6, 40)
}

function Set-ClipboardImageSafe([byte[]]$pngBytes) {
  $ms = $null
  $rawImg = $null
  $bmp = $null
  $g = $null
  try {
    $ms = New-Object System.IO.MemoryStream(,$pngBytes)
    $rawImg = [System.Drawing.Image]::FromStream($ms)
    $bmp = New-Object System.Drawing.Bitmap($rawImg.Width, $rawImg.Height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.DrawImage($rawImg, 0, 0, $rawImg.Width, $rawImg.Height)
    $g.Dispose(); $g = $null
    $rawImg.Dispose(); $rawImg = $null
    $ms.Dispose(); $ms = $null
    [System.Windows.Forms.Clipboard]::SetDataObject($bmp, $true, 6, 40)
  } finally {
    if ($g) { $g.Dispose() }
    if ($rawImg) { $rawImg.Dispose() }
    if ($ms) { $ms.Dispose() }
    if ($bmp) { $bmp.Dispose() }
  }
}

function Handle-Client($client) {
  $client.ReceiveTimeout = 6000
  $client.SendTimeout = 6000
  $stream = $client.GetStream()
  $acc = New-Object System.IO.MemoryStream
  $tmp = New-Object byte[] 8192
  $headerEnd = -1

  try {
    while ($headerEnd -lt 0) {
      $n = $stream.Read($tmp, 0, $tmp.Length)
      if ($n -le 0) { return }
      $acc.Write($tmp, 0, $n)
      if ($acc.Length -gt $MaxHeaderBytes -and $headerEnd -lt 0) {
        $probe = $acc.ToArray()
        $headerEnd = Find-HeaderEnd $probe $probe.Length
        if ($headerEnd -lt 0) {
          Send-HttpResponse $stream 431 "Request Header Fields Too Large" '{"ok":false}' ""
          return
        }
        break
      }
      $probe = $acc.ToArray()
      $headerEnd = Find-HeaderEnd $probe $probe.Length
    }

    $allRead = $acc.ToArray()
    $headerText = [System.Text.Encoding]::ASCII.GetString($allRead, 0, $headerEnd)
    $lines = $headerText -split "`r`n"
    if ($lines.Length -lt 1) { return }
    $reqParts = $lines[0].Trim() -split "\s+"
    if ($reqParts.Length -lt 2) { return }
    $method = $reqParts[0].ToUpperInvariant()
    $path = ($reqParts[1] -split "\?")[0]

    $headers = @{}
    for ($i = 1; $i -lt $lines.Length; $i++) {
      $colon = $lines[$i].IndexOf(":")
      if ($colon -gt 0) {
        $k = $lines[$i].Substring(0, $colon).Trim().ToLowerInvariant()
        $v = $lines[$i].Substring($colon + 1).Trim()
        $headers[$k] = $v
      }
    }

    $origin = ""
    if ($headers.ContainsKey("origin")) { $origin = $headers["origin"].Trim().TrimEnd("/") }
    $corsOrigin = ""
    if ($origin) {
      if ($originSet.Contains($origin)) {
        $corsOrigin = $origin
      } else {
        Write-Host "[DENY] Origin not in allowed-origins.txt: $origin"
        Send-HttpResponse $stream 403 "Forbidden" '{"ok":false,"error":"origin_not_allowed"}' ""
        return
      }
    }

    if ($method -eq "OPTIONS") {
      Send-HttpResponse $stream 204 "No Content" "" $corsOrigin $true
      return
    }

    if ($method -eq "GET" -and $path -eq "/health") {
      Send-HttpResponse $stream 200 "OK" '{"ok":true,"bridge":"scandrop-win-clip","version":1}' $corsOrigin
      return
    }

    if ($method -eq "POST" -and ($path -eq "/copy/text" -or $path -eq "/copy/image")) {
      if ($headers["x-scandrop-bridge"] -ne "1") {
        Send-HttpResponse $stream 403 "Forbidden" '{"ok":false,"error":"missing_bridge_header"}' $corsOrigin
        return
      }

      if ($headers["expect"] -eq "100-continue") {
        $cont = [System.Text.Encoding]::ASCII.GetBytes("HTTP/1.1 100 Continue`r`n`r`n")
        $stream.Write($cont, 0, $cont.Length)
        $stream.Flush()
      }

      $contentLength = 0
      if ($headers.ContainsKey("content-length")) {
        [void][int]::TryParse($headers["content-length"], [ref]$contentLength)
      }
      if ($contentLength -lt 0 -or $contentLength -gt $MaxBodyBytes) {
        Send-HttpResponse $stream 413 "Payload Too Large" '{"ok":false,"error":"payload_too_large"}' $corsOrigin
        return
      }

      $bodyStart = $headerEnd + 4
      $alreadyBody = $allRead.Length - $bodyStart
      $bodyBytes = New-Object byte[] $contentLength
      $copied = 0
      if ($alreadyBody -gt 0 -and $contentLength -gt 0) {
        $take = [Math]::Min($alreadyBody, $contentLength)
        [Array]::Copy($allRead, $bodyStart, $bodyBytes, 0, $take)
        $copied = $take
      }
      while ($copied -lt $contentLength) {
        $n = $stream.Read($bodyBytes, $copied, $contentLength - $copied)
        if ($n -le 0) { break }
        $copied += $n
      }
      if ($copied -lt $contentLength) {
        Send-HttpResponse $stream 400 "Bad Request" '{"ok":false,"error":"incomplete_body"}' $corsOrigin
        return
      }

      if ($path -eq "/copy/text") {
        $text = [System.Text.Encoding]::UTF8.GetString($bodyBytes)
        Set-ClipboardTextSafe $text
        Write-Host "[OK] Copied text ($($text.Length) chars) to Windows clipboard"
        Send-HttpResponse $stream 200 "OK" "{`"ok`":true,`"kind`":`"text`",`"chars`":$($text.Length)}" $corsOrigin
        return
      }

      if ($path -eq "/copy/image") {
        Set-ClipboardImageSafe $bodyBytes
        Write-Host "[OK] Copied image ($($bodyBytes.Length) bytes) to Windows clipboard"
        Send-HttpResponse $stream 200 "OK" "{`"ok`":true,`"kind`":`"image`",`"bytes`":$($bodyBytes.Length)}" $corsOrigin
        return
      }
    }

    Send-HttpResponse $stream 404 "Not Found" '{"ok":false,"error":"not_found"}' $corsOrigin
  } finally {
    $acc.Dispose()
  }
}

$listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
try {
  $listener.Start()
  Write-Host "=================================================="
  Write-Host " ScanDrop Windows Background Clipboard Bridge"
  Write-Host " Listening on http://127.0.0.1:$Port"
  Write-Host " Allowed origins: $($originSet -join ', ')"
  Write-Host " Edit allowed-origins.txt to add your own ScanDrop URL"
  Write-Host "=================================================="

  while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
      Handle-Client $client
    } catch {
      Write-Host "[WARN] $($_.Exception.Message)"
    } finally {
      try { $client.Close() } catch {}
    }
  }
} finally {
  try { $listener.Stop() } catch {}
  try { $mutex.ReleaseMutex() } catch {}
  $mutex.Dispose()
}
