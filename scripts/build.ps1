param(
    [string]$CountryFile,
    [string]$CountrySHA256,
    [string]$OutDir
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$repoRoot = Split-Path -Parent $PSScriptRoot
if ($CountryFile -or $CountrySHA256) {
    if (!$CountryFile -or !$CountrySHA256) {
        throw 'CountryFile and CountrySHA256 must be provided together'
    }
    $actualHash = (Get-FileHash -LiteralPath $CountryFile -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $CountrySHA256.Trim().ToLowerInvariant()) {
        throw 'Country file hash mismatch'
    }
}

$output = if ($OutDir) { [System.IO.Path]::GetFullPath($OutDir) } else { Join-Path $repoRoot 'dist' }
New-Item -ItemType Directory -Path $output -Force | Out-Null
$stage = Join-Path $output ([guid]::NewGuid().ToString('N'))

function Add-DirectoryToZip($zip, [string]$sourceDir, [string]$prefix) {
    $resolved = (Resolve-Path -LiteralPath $sourceDir).Path.TrimEnd('\', '/')
    $entries = Get-ChildItem -LiteralPath $resolved -Recurse -Force | Sort-Object FullName
    foreach ($item in $entries) {
        $relative = $item.FullName.Substring($resolved.Length + 1).Replace('\', '/')
        if ($item.PSIsContainer) {
            [void]$zip.CreateEntry("$prefix/$relative/")
        } else {
            [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $zip,
                $item.FullName,
                "$prefix/$relative",
                [System.IO.Compression.CompressionLevel]::Optimal
            )
        }
    }
}

function New-Archive([string]$directory, [string]$name) {
    $prefix = Split-Path -Leaf $directory
    $target = Join-Path $output "$name.zip"
    if (Test-Path -LiteralPath $target) {
        Remove-Item -LiteralPath $target -Force
    }
    $zip = [System.IO.Compression.ZipFile]::Open($target, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        Add-DirectoryToZip $zip $directory $prefix
    } finally {
        $zip.Dispose()
    }
    $hash = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $name.zip"
}

try {
    # Package Cloudflare Worker central server
    $worker = Join-Path $stage 'installer-gateway'
    foreach ($sub in 'src', 'public', 'sql', 'scripts') {
        New-Item -ItemType Directory -Path (Join-Path $worker $sub) -Force | Out-Null
    }
    Copy-Item -Path (Join-Path $repoRoot 'server/src/*.mjs') -Destination (Join-Path $worker 'src')
    foreach ($asset in 'admin.css', 'admin.mjs', 'admin.html', 'index.html', 'download.mjs', 'platform.mjs', 'challenges.mjs') {
        Copy-Item -LiteralPath (Join-Path $repoRoot "server/public/$asset") -Destination (Join-Path $worker 'public')
    }
    foreach ($sql in 'releases.sql', 'management.sql', 'verify.sql') {
        Copy-Item -LiteralPath (Join-Path $repoRoot "server/sql/$sql") -Destination (Join-Path $worker 'sql')
    }
    Copy-Item -LiteralPath (Join-Path $repoRoot 'server/scripts/maintenance.mjs') -Destination (Join-Path $worker 'scripts')
    Copy-Item -LiteralPath (Join-Path $repoRoot 'server/wrangler.example.toml') -Destination $worker
    Copy-Item -LiteralPath (Join-Path $repoRoot 'server/.dev.vars.example') -Destination $worker
    Copy-Item -LiteralPath (Join-Path $repoRoot 'README.md') -Destination $worker

    $checksums = @(New-Archive $worker 'installer-gateway-worker')

    # Build standalone Go download nodes
    $targets = @(
        @{ OS = 'windows'; Arch = 'amd64'; Binary = 'download-node.exe' },
        @{ OS = 'linux';   Arch = 'amd64'; Binary = 'download-node' },
        @{ OS = 'linux';   Arch = 'arm64'; Binary = 'download-node' }
    )
    $oldOS, $oldArch, $oldCGO = $env:GOOS, $env:GOARCH, $env:CGO_ENABLED
    Push-Location (Join-Path $repoRoot 'node')
    try {
        $env:CGO_ENABLED = '0'
        foreach ($t in $targets) {
            $env:GOOS = $t.OS
            $env:GOARCH = $t.Arch
            $nodeDir = Join-Path $stage "$($t.OS)-$($t.Arch)/download-node"
            New-Item -ItemType Directory -Path (Join-Path $nodeDir 'data'), (Join-Path $nodeDir 'packages') -Force | Out-Null
            go build -trimpath -buildvcs=false -o (Join-Path $nodeDir $t.Binary) .
            if ($LASTEXITCODE -ne 0) { throw "Go build failed: $($t.OS)/$($t.Arch)" }
            Copy-Item -LiteralPath (Join-Path $repoRoot 'node/.env.example') -Destination (Join-Path $nodeDir '.env')
            if ($CountryFile) {
                Copy-Item -LiteralPath $CountryFile -Destination (Join-Path $nodeDir 'data/country.csv.gz')
                $attribution = "IP Geolocation by DB-IP https://db-ip.com/ | CC BY 4.0 https://creativecommons.org/licenses/by/4.0/ | SHA-256: $actualHash | Original CSV gzip renamed country.csv.gz`n"
                [System.IO.File]::WriteAllText((Join-Path $nodeDir 'data/DB-IP.txt'), $attribution, [System.Text.UTF8Encoding]::new($false))
            }
            $checksums += New-Archive $nodeDir "download-node-$($t.OS)-$($t.Arch)"
        }
    } finally {
        Pop-Location
        $env:GOOS, $env:GOARCH, $env:CGO_ENABLED = $oldOS, $oldArch, $oldCGO
    }

    $sumsPath = Join-Path $output 'SHA256SUMS'
    [System.IO.File]::WriteAllText($sumsPath, (($checksums -join "`n") + "`n"), [System.Text.Encoding]::ASCII)
    $checksums
} finally {
    if ((Test-Path -LiteralPath $stage) -and
        (Split-Path -Parent $stage) -eq $output -and
        (Split-Path -Leaf $stage) -match '^[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}
