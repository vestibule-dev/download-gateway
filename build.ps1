param([string]$CountryFile, [string]$CountrySHA256)

$ErrorActionPreference = 'Stop'
if ((Get-Location).Path -ne $PSScriptRoot) { throw 'Run from the installer-gateway directory' }
if ($CountryFile -or $CountrySHA256) {
    if (!$CountryFile -or !$CountrySHA256 -or (Get-FileHash -LiteralPath $CountryFile).Hash -ne $CountrySHA256) {
        throw 'Country file hash mismatch'
    }
}
$output = Join-Path $PSScriptRoot 'dist'
$stage = Join-Path $output ([guid]::NewGuid().ToString('N'))
$worker = Join-Path $stage 'installer-gateway'
New-Item -ItemType Directory -Path $worker -Force | Out-Null
$files = 'admin.mjs','authorization.mjs','captcha.mjs','check.mjs','config.mjs','edge.mjs','releases.mjs',
    'maintenance.mjs','releases.sql','management.sql','verify.sql','wrangler.example.toml','.dev.vars.example','README.md','DEPLOY.md'
Copy-Item -LiteralPath $files -Destination $worker
New-Item -ItemType Directory -Path "$worker/public" | Out-Null
foreach ($asset in 'admin.css','admin.mjs','admin.html','index.html','download.mjs','platform.mjs') {
    Copy-Item -LiteralPath "public/$asset" -Destination "$worker/public"
}
function Archive($directory,$name) {
    $target = Join-Path $output "$name.zip"
    $zip = [System.IO.File]::Open($target,[System.IO.FileMode]::Create)
    try {
        [System.IO.Compression.ZipFile]::CreateFromDirectory($directory,$zip,[System.IO.Compression.CompressionLevel]::Optimal,$true)
    } finally { $zip.Dispose() }
    $hash = (Get-FileHash -LiteralPath $target).Hash.ToLowerInvariant()
    "$hash  $name.zip"
}
$checksums = @(Archive $worker 'installer-gateway-worker')
$oldOS,$oldArch,$oldCGO = $env:GOOS,$env:GOARCH,$env:CGO_ENABLED
try {
    $env:GOARCH = 'amd64'
    $env:CGO_ENABLED = '0'
    foreach ($platform in 'windows','linux') {
        $env:GOOS = $platform
        $node = Join-Path $stage "$platform/download-node"
        New-Item -ItemType Directory -Path "$node/data","$node/packages" -Force | Out-Null
        $binary = if ($platform -eq 'windows') { 'download-node.exe' } else { 'download-node' }
        go build -trimpath -buildvcs=false -o "$node/$binary" .
        if ($LASTEXITCODE -ne 0) { throw "Go build failed: $platform" }
        Copy-Item -LiteralPath '.env.example' -Destination "$node/.env"
        if ($CountryFile) {
            Copy-Item -LiteralPath $CountryFile -Destination "$node/data/country.csv.gz"
            'IP Geolocation by DB-IP https://db-ip.com/ | CC BY 4.0 https://creativecommons.org/licenses/by/4.0/ | Original CSV gzip renamed country.csv.gz' |
                Set-Content -LiteralPath "$node/data/DB-IP.txt" -Encoding utf8
        }
        $checksums += Archive $node "download-node-$platform-amd64"
    }
} finally {
    $env:GOOS,$env:GOARCH,$env:CGO_ENABLED = $oldOS,$oldArch,$oldCGO
}
$checksums | Set-Content -LiteralPath "$output/SHA256SUMS" -Encoding ascii
if ((Resolve-Path -LiteralPath $stage).Path -eq $stage -and
    (Split-Path -Parent $stage) -eq $output -and (Split-Path -Leaf $stage) -match '^[a-f0-9]{32}$') {
    Remove-Item -LiteralPath $stage -Recurse -Force
}
$checksums
